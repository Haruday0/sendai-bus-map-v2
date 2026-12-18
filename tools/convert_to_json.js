const fs = require("fs");
const { parse } = require("csv-parse/sync");
const axios = require("axios");
const path = require("path");

// フォルダパスの設定
const repoRoot = path.join(__dirname, "..");
const inputDir = path.join(repoRoot, "gtfs_raw");
const outputDir = path.join(repoRoot, "server", "data");

// BOM（目に見えない制御文字）があってもなくても自動で安全に読み込む処理
function readCsv(dir, file) {
  const filePath = path.join(dir, file);
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
  return parse(content, {
    columns: true,
    skip_empty_lines: true,
    bom: true,
  });
}

function isValidYmd(str) {
  return typeof str === "string" && /^\d{8}$/.test(str);
}

function addDaysYmd(ymd, days) {
  const y = parseInt(ymd.slice(0, 4), 10);
  const m = parseInt(ymd.slice(4, 6), 10) - 1;
  const d = parseInt(ymd.slice(6, 8), 10);
  const dt = new Date(Date.UTC(y, m, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

function detectFeedDirs(rootDir) {
  if (!fs.existsSync(rootDir)) return { mode: "none", feeds: [] };

  // 直下に routes.txt があれば従来の単一フィードモード
  if (fs.existsSync(path.join(rootDir, "routes.txt"))) {
    return {
      mode: "single",
      feeds: [{ id: "default", dir: rootDir, source: path.basename(rootDir) }],
    };
  }

  // サブフォルダに routes.txt を持つディレクトリがあればマルチフィードモード
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const subFeeds = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = path.join(rootDir, entry.name);
    if (!fs.existsSync(path.join(subDir, "routes.txt"))) continue;

    const feedInfo = readCsv(subDir, "feed_info.txt")[0] || {};
    const folderDateMatch = entry.name.match(/(?:^|[-_])(\d{8})$/);
    const start = folderDateMatch
      ? folderDateMatch[1]
      : (feedInfo.feed_start_date || "").trim();

    if (!isValidYmd(start)) {
      throw new Error(
        `フィードの開始日を判定できません: ${entry.name}（フォルダ名末尾のYYYYMMDDまたはfeed_info.txtのfeed_start_dateが必要です）`,
      );
    }

    let explicitEnd = "";
    const versionMatch = (feedInfo.feed_version || "")
      .trim()
      .match(/^(\d{8})_(\d{8})$/);
    if (versionMatch && isValidYmd(versionMatch[2])) {
      explicitEnd = versionMatch[2];
    }

    const id = folderDateMatch ? folderDateMatch[1] : entry.name;
    subFeeds.push({
      id,
      dir: subDir,
      source: entry.name,
      start,
      feedEnd: isValidYmd((feedInfo.feed_end_date || "").trim())
        ? feedInfo.feed_end_date.trim()
        : "",
      explicitEnd,
    });
  }

  if (subFeeds.length === 0) {
    return { mode: "none", feeds: [] };
  }

  // 開始日の昇順に並べる
  subFeeds.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));

  // ID重複チェック
  const seenIds = new Set();
  for (const f of subFeeds) {
    if (seenIds.has(f.id)) {
      throw new Error(`フィードIDが重複しています: ${f.id} (${f.source})`);
    }
    seenIds.add(f.id);
  }

  // end の算出
  for (let i = 0; i < subFeeds.length; i++) {
    const cur = subFeeds[i];
    const next = i + 1 < subFeeds.length ? subFeeds[i + 1] : null;
    const prevDayOfNext = next ? addDaysYmd(next.start, -1) : "";

    if (cur.explicitEnd && (!next || cur.explicitEnd < prevDayOfNext)) {
      cur.end = cur.explicitEnd;
    } else if (next) {
      cur.end = prevDayOfNext;
    } else {
      cur.end = cur.feedEnd;
    }
  }

  return { mode: "multi", feeds: subFeeds };
}

function parseFeedData(feedDir, shapesToGenerate, globalStopsJson) {
  const calendar = readCsv(feedDir, "calendar.txt");
  const calendarDates = readCsv(feedDir, "calendar_dates.txt");
  const offices = readCsv(feedDir, "office_jp.txt");
  const patterns = readCsv(feedDir, "pattern_jp.txt");
  const routes = readCsv(feedDir, "routes.txt");
  const stopTimes = readCsv(feedDir, "stop_times.txt");
  const translations = readCsv(feedDir, "translations.txt");
  const stops = readCsv(feedDir, "stops.txt");
  const trips = readCsv(feedDir, "trips.txt");

  if (routes.length === 0) {
    throw new Error(`${feedDir} に routes.txt のデータがありません。`);
  }

  const targetRouteIds = new Set(routes.map((r) => r.route_id));

  const stopYomiMap = {};
  translations.forEach((t) => {
    if (
      t.table_name === "stops" &&
      t.field_name === "stop_name" &&
      t.language === "ja-Hrkt"
    ) {
      stopYomiMap[t.field_value] = t.translation;
    }
  });

  const stopsJson = {};
  stops.forEach((s) => {
    const stopObj = {
      name: s.stop_name,
      yomi: stopYomiMap[s.stop_name] || "",
      lat: parseFloat(s.stop_lat),
      lng: parseFloat(s.stop_lon),
      platform: s.platform_code || "",
    };
    stopsJson[s.stop_id] = stopObj;
    globalStopsJson[s.stop_id] = stopObj;
  });

  const routesJson = {};
  routes.forEach((r) => {
    const rawColor = (r.route_color || "").trim();
    const color = rawColor && rawColor !== "000000" ? rawColor : "A3D742";
    routesJson[r.route_id] = {
      short_name: r.route_short_name,
      color,
      office_id: r.jp_office_id,
    };
  });

  const officeMap = {};
  offices.forEach((o) => (officeMap[o.office_id] = o.office_name));

  const patternMap = {};
  patterns.forEach((p) => {
    patternMap[p.jp_pattern_id] = p.via_stop || "";
  });

  const calendarJson = {};
  calendar.forEach((c) => {
    calendarJson[c.service_id] = {
      days: [
        c.monday,
        c.tuesday,
        c.wednesday,
        c.thursday,
        c.friday,
        c.saturday,
        c.sunday,
      ],
      start: c.start_date,
      end: c.end_date,
    };
  });

  const stopTimesMap = new Map();
  stopTimes.forEach((st) => {
    if (!stopTimesMap.has(st.trip_id)) stopTimesMap.set(st.trip_id, []);
    stopTimesMap.get(st.trip_id).push(st);
  });

  const timetablesJson = {};
  const validTrips = trips.filter((t) => targetRouteIds.has(t.route_id));

  validTrips.forEach((trip) => {
    const routeId = trip.route_id;
    if (!timetablesJson[routeId]) timetablesJson[routeId] = {};
    const myStopTimes = (stopTimesMap.get(trip.trip_id) || []).sort(
      (a, b) => parseInt(a.stop_sequence, 10) - parseInt(b.stop_sequence, 10),
    );
    if (myStopTimes.length < 2) return;

    timetablesJson[routeId][trip.trip_id] = {
      headsign: trip.trip_headsign,
      service_id: trip.service_id,
      office_id: trip.jp_office_id,
      via: patternMap[trip.jp_pattern_id] || "",
      stops: myStopTimes.map((st) => ({
        time: st.departure_time,
        stop_id: st.stop_id,
      })),
    };
    const patternKey = myStopTimes.map((s) => s.stop_id).join("|");
    if (!shapesToGenerate.has(patternKey)) {
      shapesToGenerate.set(patternKey, {
        route_id: routeId,
        headsign: trip.trip_headsign,
        stops: myStopTimes,
      });
    }
  });

  const extraJson = { offices: officeMap, calendar_dates: calendarDates };

  return {
    stopsJson,
    routesJson,
    timetablesJson,
    calendarJson,
    extraJson,
  };
}

async function generateShapes(shapesToGenerate, stopsLookup) {
  const manualShapesPath = path.join(__dirname, "manual_shapes.json");
  let manualShapes = {};
  if (fs.existsSync(manualShapesPath)) {
    manualShapes = JSON.parse(fs.readFileSync(manualShapesPath, "utf-8"));
  }

  const existingShapesPath = path.join(outputDir, "shapes.json");
  let existingShapes = {};
  if (fs.existsSync(existingShapesPath)) {
    existingShapes = JSON.parse(fs.readFileSync(existingShapesPath, "utf-8"));
  }

  const shapesJson = {};
  console.log(
    `${shapesToGenerate.size} 個の運行パターンについて、道路形状（ジオメトリ）の整合性を確認しています...`,
  );
  let counter = 1;
  let reusedCount = 0;
  let manualCount = 0;
  let generatedCount = 0;

  for (const [patternKey, info] of shapesToGenerate) {
    if (manualShapes[patternKey]) {
      process.stdout.write(
        `\r   [${counter}/${shapesToGenerate.size}] [MANUAL] ${info.headsign}...      `,
      );
      shapesJson[patternKey] = manualShapes[patternKey];
      manualCount++;
      counter++;
      continue;
    }

    if (existingShapes[patternKey]) {
      process.stdout.write(
        `\r   [${counter}/${shapesToGenerate.size}] [REUSED] ${info.headsign}...      `,
      );
      shapesJson[patternKey] = existingShapes[patternKey];
      reusedCount++;
      counter++;
      continue;
    }

    generatedCount++;
    process.stdout.write(
      `\r   [${counter}/${shapesToGenerate.size}] [GENERATED] ${info.headsign}...      `,
    );
    const stopCoords = info.stops
      .map((st) => stopsLookup[st.stop_id])
      .filter((c) => c);

    if (stopCoords.length < 2) {
      counter++;
      continue;
    }

    let fullCoordinates = [];
    const chunkSize = 20;

    for (let i = 0; i < stopCoords.length - 1; i += chunkSize) {
      const chunk = stopCoords.slice(i, i + chunkSize + 1);
      const coordsStr = chunk.map((c) => `${c.lng},${c.lat}`).join(";");
      try {
        const url = `https://router.project-osrm.org/route/v1/driving/${coordsStr}?overview=full&geometries=geojson`;
        const res = await axios.get(url);
        if (res.data.code === "Ok") {
          const segmentCoords = res.data.routes[0].geometry.coordinates;
          if (fullCoordinates.length > 0) segmentCoords.shift();
          fullCoordinates = fullCoordinates.concat(segmentCoords);
        }
      } catch (e) {
        console.error(`\nOSRM Error: ${e.message}`);
        const straight = chunk.map((c) => [c.lng, c.lat]);
        if (fullCoordinates.length > 0) straight.shift();
        fullCoordinates = fullCoordinates.concat(straight);
      }
    }

    const stopIndices = [];
    stopCoords.forEach((stop) => {
      let closestDist = Infinity;
      let closestIdx = 0;
      const searchStart =
        stopIndices.length > 0 ? stopIndices[stopIndices.length - 1] : 0;
      for (let i = searchStart; i < fullCoordinates.length; i++) {
        const p = fullCoordinates[i];
        const d = Math.pow(p[0] - stop.lng, 2) + Math.pow(p[1] - stop.lat, 2);
        if (d < closestDist) {
          closestDist = d;
          closestIdx = i;
        }
      }
      stopIndices.push(closestIdx);
    });

    shapesJson[patternKey] = {
      coordinates: fullCoordinates,
      stop_indices: stopIndices,
    };

    await new Promise((r) => setTimeout(r, 1500));
    counter++;
  }

  console.log(
    `\n構成完了: 既存ジオメトリ再利用 ${reusedCount} 件 / 新規ジオメトリ生成 ${generatedCount} 件 / 手動定義適用 ${manualCount} 件`,
  );

  // --- 高速パッチ & 最終データ生成 ---
  console.log(
    "\n差分パッチを適用し、インクリメンタルなルート最適化を実行しています...",
  );
  const finalShapes = {};

  // 部分置換データの準備（A|...|B 形式）
  const segmentOverrides = {};
  Object.entries(manualShapes).forEach(([key, data]) => {
    if (key.includes("|...|")) {
      const stopIdsInTemplate = key.split("|...|");
      if (
        data.stop_indices &&
        data.stop_indices.length === stopIdsInTemplate.length
      ) {
        for (let i = 0; i < stopIdsInTemplate.length - 1; i++) {
          const startId = stopIdsInTemplate[i];
          const endId = stopIdsInTemplate[i + 1];
          const startIdx = data.stop_indices[i];
          const endIdx = data.stop_indices[i + 1];
          const segmentCoords = data.coordinates.slice(startIdx, endIdx + 1);
          segmentOverrides[`${startId}|${endId}`] = segmentCoords;
        }
      } else {
        const [startId, endId] = stopIdsInTemplate;
        segmentOverrides[`${startId}|${endId}`] = data.coordinates;
      }
    }
  });

  Object.keys(shapesJson).forEach((patternKey) => {
    if (manualShapes[patternKey] && !patternKey.includes("|...|")) {
      finalShapes[patternKey] = manualShapes[patternKey];
      return;
    }

    const current = {
      coordinates: [...shapesJson[patternKey].coordinates],
      stop_indices: [...shapesJson[patternKey].stop_indices],
    };

    const stopIds = patternKey.split("|");

    Object.entries(segmentOverrides).forEach(([segKey, newCoords]) => {
      const [startId, endId] = segKey.split("|");
      const startIndex = stopIds.indexOf(startId);
      const endIndex = stopIds.indexOf(endId);

      if (startIndex !== -1 && endIndex !== -1 && startIndex < endIndex) {
        const startCoordIdx = current.stop_indices[startIndex];
        const endCoordIdx = current.stop_indices[endIndex];
        const head = current.coordinates.slice(0, startCoordIdx);
        const tail = current.coordinates.slice(endCoordIdx + 1);
        current.coordinates = [...head, ...newCoords, ...tail];
        const diff = newCoords.length - (endCoordIdx - startCoordIdx + 1);
        for (let i = endIndex; i < current.stop_indices.length; i++) {
          current.stop_indices[i] += diff;
        }
      }
    });
    finalShapes[patternKey] = current;
  });

  return finalShapes;
}

function writeJson(dir, name, data) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
}

async function start() {
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const detected = detectFeedDirs(inputDir);
  if (detected.mode === "none") {
    console.error("Error: gtfs_raw フォルダに有効なGTFSデータがありません。");
    process.exitCode = 1;
    return;
  }

  const shapesToGenerate = new Map();
  const globalStopsJson = {};

  if (detected.mode === "single") {
    console.log("単一フィードモードでGTFSデータの解析およびジオメトリ生成を開始します...");
    const parsed = parseFeedData(
      detected.feeds[0].dir,
      shapesToGenerate,
      globalStopsJson,
    );
    const finalShapes = await generateShapes(shapesToGenerate, globalStopsJson);

    writeJson(outputDir, "stops.json", parsed.stopsJson);
    writeJson(outputDir, "routes.json", parsed.routesJson);
    writeJson(outputDir, "timetables.json", parsed.timetablesJson);
    writeJson(outputDir, "shapes.json", finalShapes);
    writeJson(outputDir, "calendar.json", parsed.calendarJson);
    writeJson(outputDir, "extra.json", parsed.extraJson);

    console.log("\n全プロセスの実行が完了しました。");
    return;
  }

  console.log(
    `マルチフィードモードで ${detected.feeds.length} 件のGTFSデータを変換します...`,
  );

  const indexEntries = [];
  const parsedByFeed = [];

  for (const feed of detected.feeds) {
    console.log(
      `  - 解析中: ${feed.source} (id=${feed.id}, start=${feed.start}, end=${feed.end || "指定なし"})`,
    );
    const parsed = parseFeedData(feed.dir, shapesToGenerate, globalStopsJson);
    parsedByFeed.push({ feed, parsed });
    indexEntries.push({
      id: feed.id,
      dir: `feeds/${feed.id}`,
      start: feed.start,
      end: feed.end || "",
      source: feed.source,
    });
  }

  const finalShapes = await generateShapes(shapesToGenerate, globalStopsJson);

  // 共有 shapes.json を出力
  writeJson(outputDir, "shapes.json", finalShapes);

  // 各フィードの JSON を server/data/feeds/<id>/ に出力
  for (const { feed, parsed } of parsedByFeed) {
    const feedOutDir = path.join(outputDir, "feeds", feed.id);
    writeJson(feedOutDir, "stops.json", parsed.stopsJson);
    writeJson(feedOutDir, "routes.json", parsed.routesJson);
    writeJson(feedOutDir, "timetables.json", parsed.timetablesJson);
    writeJson(feedOutDir, "calendar.json", parsed.calendarJson);
    writeJson(feedOutDir, "extra.json", parsed.extraJson);
  }

  // 既存 feeds_index.json に fallback があれば維持
  const indexPath = path.join(outputDir, "feeds_index.json");
  let existingFallback = "";
  if (fs.existsSync(indexPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(indexPath, "utf-8"));
      if (typeof existing.fallback === "string") {
        existingFallback = existing.fallback;
      }
    } catch {
      // 無視して再生成
    }
  }

  const indexJson = {
    feeds: indexEntries,
    fallback: existingFallback,
  };
  fs.writeFileSync(indexPath, JSON.stringify(indexJson, null, 2));

  console.log("\nマルチフィードの変換が完了しました。");
  console.log(`  インデックス: ${indexPath}`);
  console.log(`  共有シェイプ: ${path.join(outputDir, "shapes.json")}`);
}

start().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
