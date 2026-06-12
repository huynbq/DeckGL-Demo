const PERSON_RECORD_SIZE = 18;
const CHUNK_LIMIT = 100_000;
const GRID_COLS = 512;
const GRID_ROWS = 512;
const MAX_CANDIDATES_PER_SCREEN_CELL = 100;

const MALE_COLOR = [0, 128, 255, 255] as const;
const FEMALE_COLOR = [255, 0, 128, 255] as const;

type Bounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

type Store = {
  total: number;
  loaded: number;
  bounds: Bounds;
  ids: BigUint64Array;
  positions: Float32Array;
  ages: Uint8Array;
  genders: Uint8Array;
  cellOffsets: Uint32Array | null;
  pointIndices: Uint32Array | null;
};

const store: Store = {
  total: 0,
  loaded: 0,
  bounds: { west: 0, south: 0, east: 0, north: 0 },
  ids: new BigUint64Array(0),
  positions: new Float32Array(0),
  ages: new Uint8Array(0),
  genders: new Uint8Array(0),
  cellOffsets: null,
  pointIndices: null,
};

type WorkerCtx = {
  postMessage(message: unknown, transfer: Transferable[]): void;
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

const ctx = self as unknown as WorkerCtx;

let apiUrl = "";
let abortController: AbortController | null = null;

function getSamplingConfig(zoom: number) {
  if (zoom < 5) return { cellPixels: 8, maxPerCell: 8 };
  if (zoom < 7) return { cellPixels: 6, maxPerCell: 10 };
  if (zoom < 9) return { cellPixels: 5, maxPerCell: 10 };
  if (zoom < 11) return { cellPixels: 4, maxPerCell: 10 };
  if (zoom < 13) return { cellPixels: 3, maxPerCell: 12 };
  return { cellPixels: 2, maxPerCell: 16 };
}

function getRepresentativeCount(realCount: number, maxPerCell: number, zoom: number) {
  if (realCount <= 0) return 0;

  const densityScale = zoom < 7 ? Math.sqrt(realCount) * 1.5 : Math.sqrt(realCount);
  return Math.min(maxPerCell, Math.max(1, Math.ceil(densityScale)));
}

function getDensityWeight(realCount: number, maxRealCount: number) {
  if (realCount <= 0 || maxRealCount <= 1) return realCount > 0 ? 1 : 0;
  return Math.log1p(realCount) / Math.log1p(maxRealCount);
}

function getDensityAlpha(weight: number) {
  const emphasizedWeight = Math.sqrt(weight);
  return Math.round(25 + emphasizedWeight * 230);
}

function decodeChunk(buffer: ArrayBuffer, pointCount: number, offset: number) {
  const view = new DataView(buffer);

  for (let i = 0; i < pointCount; i++) {
    const recordOffset = i * PERSON_RECORD_SIZE;
    const index = offset + i;

    store.ids[index] = view.getBigUint64(recordOffset, true);
    store.positions[index * 2] = view.getFloat32(recordOffset + 8, true);
    store.positions[index * 2 + 1] = view.getFloat32(recordOffset + 12, true);
    store.ages[index] = view.getUint8(recordOffset + 16);
    store.genders[index] = view.getUint8(recordOffset + 17);
  }
}

function getLastIdFromChunk(buffer: ArrayBuffer, pointCount: number) {
  if (pointCount === 0) return 0n;

  const view = new DataView(buffer);
  return view.getBigUint64((pointCount - 1) * PERSON_RECORD_SIZE, true);
}

function buildSpatialIndex() {
  const { bounds, positions, loaded } = store;
  if (loaded === 0) return;

  const totalCells = GRID_COLS * GRID_ROWS;
  const cellCounts = new Uint32Array(totalCells);
  const cellOffsets = new Uint32Array(totalCells + 1);
  const pointIndices = new Uint32Array(loaded);

  const lonRange = (bounds.east - bounds.west) || 1;
  const latRange = (bounds.north - bounds.south) || 1;

  for (let i = 0; i < loaded; i++) {
    const lon = positions[i * 2];
    const lat = positions[i * 2 + 1];
    const cellX = Math.min(
      Math.floor(((lon - bounds.west) / lonRange) * GRID_COLS),
      GRID_COLS - 1,
    );
    const cellY = Math.min(
      Math.floor(((lat - bounds.south) / latRange) * GRID_ROWS),
      GRID_ROWS - 1,
    );
    cellCounts[cellY * GRID_COLS + cellX]++;
  }

  let off = 0;
  for (let i = 0; i < totalCells; i++) {
    cellOffsets[i] = off;
    off += cellCounts[i];
  }
  cellOffsets[totalCells] = off;

  const writeOffsets = new Uint32Array(cellOffsets);

  for (let i = 0; i < loaded; i++) {
    const lon = positions[i * 2];
    const lat = positions[i * 2 + 1];
    const cellX = Math.min(
      Math.floor(((lon - bounds.west) / lonRange) * GRID_COLS),
      GRID_COLS - 1,
    );
    const cellY = Math.min(
      Math.floor(((lat - bounds.south) / latRange) * GRID_ROWS),
      GRID_ROWS - 1,
    );
    const cellIndex = cellY * GRID_COLS + cellX;
    pointIndices[writeOffsets[cellIndex]] = i;
    writeOffsets[cellIndex]++;
  }

  store.cellOffsets = cellOffsets;
  store.pointIndices = pointIndices;
}

function selectPoints(bounds: Bounds, zoom: number, width: number, height: number) {
  const {
    positions,
    ages,
    genders,
    loaded,
    bounds: dataBounds,
    cellOffsets,
    pointIndices,
  } = store;

  if (loaded === 0 || !cellOffsets || !pointIndices) {
    return {
      ids: new BigUint64Array(0),
      positions: new Float32Array(0),
      colors: new Uint8Array(0),
      ages: new Uint8Array(0),
      genders: new Uint8Array(0),
      densities: new Uint32Array(0),
      weights: new Float32Array(0),
      count: 0,
    };
  }

  const lonRange = (dataBounds.east - dataBounds.west) || 1;
  const latRange = (dataBounds.north - dataBounds.south) || 1;

  const cellXMin = Math.max(
    0,
    Math.floor(((bounds.west - dataBounds.west) / lonRange) * GRID_COLS),
  );
  const cellXMax = Math.min(
    GRID_COLS - 1,
    Math.floor(((bounds.east - dataBounds.west) / lonRange) * GRID_COLS),
  );
  const cellYMin = Math.max(
    0,
    Math.floor(((bounds.south - dataBounds.south) / latRange) * GRID_ROWS),
  );
  const cellYMax = Math.min(
    GRID_ROWS - 1,
    Math.floor(((bounds.north - dataBounds.south) / latRange) * GRID_ROWS),
  );

  const samplingConfig = getSamplingConfig(zoom);
  const columns = Math.max(1, Math.ceil(width / samplingConfig.cellPixels));
  const rows = Math.max(1, Math.ceil(height / samplingConfig.cellPixels));
  const screenCellTotal = columns * rows;
  const screenCellCounts = new Uint32Array(screenCellTotal);
  const candidateCounts = new Uint8Array(screenCellTotal);
  const candidates = new Uint32Array(
    screenCellTotal * MAX_CANDIDATES_PER_SCREEN_CELL,
  );

  const lonCellSize = ((bounds.east - bounds.west) / columns) || 1;
  const latCellSize = ((bounds.north - bounds.south) / rows) || 1;

  let maxVisibleCellCount = 0;

  for (let cy = cellYMin; cy <= cellYMax; cy++) {
    for (let cx = cellXMin; cx <= cellXMax; cx++) {
      const cellIndex = cy * GRID_COLS + cx;
      const start = cellOffsets[cellIndex];
      const end = cellOffsets[cellIndex + 1];

      for (let k = start; k < end; k++) {
        const i = pointIndices[k];
        const lon = positions[i * 2];
        const lat = positions[i * 2 + 1];

        if (
          lon < bounds.west ||
          lon > bounds.east ||
          lat < bounds.south ||
          lat > bounds.north
        )
          continue;

        const screenCellX = Math.max(
          0,
          Math.min(Math.floor((lon - bounds.west) / lonCellSize), columns - 1),
        );
        const screenCellY = Math.max(
          0,
          Math.min(Math.floor((lat - bounds.south) / latCellSize), rows - 1),
        );
        const screenCellIndex = screenCellY * columns + screenCellX;

        const realCount = screenCellCounts[screenCellIndex] + 1;
        screenCellCounts[screenCellIndex] = realCount;
        if (realCount > maxVisibleCellCount) maxVisibleCellCount = realCount;

        const candidateCount = candidateCounts[screenCellIndex];
        if (candidateCount < MAX_CANDIDATES_PER_SCREEN_CELL) {
          candidates[
            screenCellIndex * MAX_CANDIDATES_PER_SCREEN_CELL + candidateCount
          ] = i;
          candidateCounts[screenCellIndex] = candidateCount + 1;
        }
      }
    }
  }

  const outPositions: number[] = [];
  const outColors: number[] = [];
  const outAges: number[] = [];
  const outGenders: number[] = [];
  const outIds: bigint[] = [];
  const outDensities: number[] = [];
  const outWeights: number[] = [];

  for (let screenCellIndex = 0; screenCellIndex < screenCellTotal; screenCellIndex++) {
    const realCount = screenCellCounts[screenCellIndex];
    if (realCount === 0) continue;

    const candidateCount = candidateCounts[screenCellIndex];
    const representativeCount = Math.min(
      candidateCount,
      getRepresentativeCount(realCount, samplingConfig.maxPerCell, zoom),
    );
    const weight = getDensityWeight(realCount, maxVisibleCellCount);
    const alpha = getDensityAlpha(weight);

    for (let candidateOffset = 0; candidateOffset < representativeCount; candidateOffset++) {
      const i = candidates[
        screenCellIndex * MAX_CANDIDATES_PER_SCREEN_CELL + candidateOffset
      ];
      const lon = positions[i * 2];
      const lat = positions[i * 2 + 1];
      const color = genders[i] === 0 ? MALE_COLOR : FEMALE_COLOR;

      outPositions.push(lon, lat);
      outColors.push(color[0], color[1], color[2], alpha);
      outAges.push(ages[i]);
      outGenders.push(genders[i]);
      outIds.push(store.ids[i]);
      outDensities.push(realCount);
      outWeights.push(weight);
    }
  }

  return {
    ids: new BigUint64Array(outIds),
    positions: new Float32Array(outPositions),
    colors: new Uint8Array(outColors),
    ages: new Uint8Array(outAges),
    genders: new Uint8Array(outGenders),
    densities: new Uint32Array(outDensities),
    weights: new Float32Array(outWeights),
    count: outPositions.length / 2,
  };
}

async function loadChunks() {
  let afterId = 0n;

  try {
    store.ids = new BigUint64Array(store.total);
    store.positions = new Float32Array(store.total * 2);
    store.ages = new Uint8Array(store.total);
    store.genders = new Uint8Array(store.total);

    while (true) {
      if (abortController?.signal.aborted) break;

      const response = await fetch(
        `${apiUrl}/api/points/chunk?afterId=${afterId}&limit=${CHUNK_LIMIT}`,
        { signal: abortController?.signal },
      );

      if (!response.ok) {
        ctx.postMessage({
          type: "error",
          message: `Chunk request failed: ${response.status}`,
        });
        break;
      }

      const buffer = await response.arrayBuffer();
      const headerPointCount = response.headers.get("x-point-count");
      const pointCount = headerPointCount === null
        ? Math.floor(buffer.byteLength / PERSON_RECORD_SIZE)
        : Number(headerPointCount);
      const nextAfterId = response.headers.get("x-next-after-id");
      const hasMoreHeader = response.headers.get("x-has-more");
      const hasMore = hasMoreHeader === null
        ? pointCount === CHUNK_LIMIT
        : hasMoreHeader === "true";

      if (pointCount === 0) break;

      decodeChunk(buffer, pointCount, store.loaded);
      store.loaded += pointCount;

      ctx.postMessage({
        type: "progress",
        loaded: store.loaded,
        total: store.total,
      });

      if (!hasMore) break;
      afterId = nextAfterId === null
        ? getLastIdFromChunk(buffer, pointCount)
        : BigInt(nextAfterId);
    }

    buildSpatialIndex();

    ctx.postMessage({
      type: "ready",
      loaded: store.loaded,
      total: store.total,
    });
  } catch (err) {
    if (!abortController?.signal.aborted) {
      ctx.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

ctx.onmessage = (event: MessageEvent) => {
  const msg = event.data;

  if (msg.type === "init") {
    apiUrl = msg.apiUrl;
    store.total = msg.total;
    store.bounds = msg.bounds;
    abortController = new AbortController();
    loadChunks();
    return;
  }

  if (msg.type === "select") {
    const result = selectPoints(msg.bounds, msg.zoom, msg.width, msg.height);
    ctx.postMessage(
      {
        type: "selection",
        requestId: msg.requestId,
        ids: result.ids,
        positions: result.positions,
        colors: result.colors,
        ages: result.ages,
        genders: result.genders,
        densities: result.densities,
        weights: result.weights,
        count: result.count,
      },
      [
        result.ids.buffer,
        result.positions.buffer,
        result.colors.buffer,
        result.ages.buffer,
        result.genders.buffer,
        result.densities.buffer,
        result.weights.buffer,
      ],
    );
    return;
  }
};
