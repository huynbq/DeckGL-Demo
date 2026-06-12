import "./App.css";
import { useEffect, useMemo, useState } from "react";
import { WebMercatorViewport } from "@deck.gl/core";
import type { Color, MapViewState } from "@deck.gl/core";
import { DeckGL } from "@deck.gl/react";
import { ScatterplotLayer } from "@deck.gl/layers";
import { Map } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000";
const PERSON_RECORD_SIZE = 18;
const MAX_POINTS_PER_REQUEST = 300000;

const INITIAL_VIEW_STATE: MapViewState = {
  longitude: 106.6297,
  latitude: 16.0471,
  zoom: 5.4,
  pitch: 0,
  bearing: 0,
};

type AgeBucket = {
  label: string;
  count: number;
};

type PopulationStats = {
  total: number;
  male: number;
  female: number;
  minAge: number;
  maxAge: number;
  averageAge: number;
  ageBuckets: AgeBucket[];
};

type BackendMetadata = {
  stats: PopulationStats;
};

type Bounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

type BinaryPoints = {
  ids: BigUint64Array;
  positions: Float32Array;
  colors: Uint8Array;
  ages: Uint8Array;
  genders: Uint8Array;
  length: number;
};

const MALE_COLOR = [0, 128, 255, 255] as const satisfies Color;
const FEMALE_COLOR = [255, 0, 128, 255] as const satisfies Color;

const EMPTY_STATS: PopulationStats = {
  total: 0,
  male: 0,
  female: 0,
  minAge: 0,
  maxAge: 0,
  averageAge: 0,
  ageBuckets: [
    { label: "0-17", count: 0 },
    { label: "18-34", count: 0 },
    { label: "35-54", count: 0 },
    { label: "55+", count: 0 },
  ],
};

function getPointMinPixels(zoom: number) {
  if (zoom <= 6) return 2.2;
  if (zoom <= 8) return 1.6;
  return 1;
}

function getViewportBounds(viewState: MapViewState): Bounds {
  const viewport = new WebMercatorViewport({
    ...viewState,
    width: window.innerWidth,
    height: window.innerHeight,
  });

  const [west, north] = viewport.unproject([0, 0]);
  const [east, south] = viewport.unproject([
    window.innerWidth,
    window.innerHeight,
  ]);

  return { west, south, east, north };
}

function decodeBinaryPoints(buffer: ArrayBuffer): BinaryPoints {
  const length = Math.floor(buffer.byteLength / PERSON_RECORD_SIZE);
  const view = new DataView(buffer);
  const ids = new BigUint64Array(length);
  const positions = new Float32Array(length * 2);
  const colors = new Uint8Array(length * 4);
  const ages = new Uint8Array(length);
  const genders = new Uint8Array(length);

  for (let index = 0; index < length; index += 1) {
    const offset = index * PERSON_RECORD_SIZE;
    const gender = view.getUint8(offset + 17);
    const color = gender === 0 ? MALE_COLOR : FEMALE_COLOR;

    ids[index] = view.getBigUint64(offset, true);
    positions[index * 2] = view.getFloat32(offset + 8, true);
    positions[index * 2 + 1] = view.getFloat32(offset + 12, true);
    ages[index] = view.getUint8(offset + 16);
    genders[index] = gender;
    colors[index * 4] = color[0];
    colors[index * 4 + 1] = color[1];
    colors[index * 4 + 2] = color[2];
    colors[index * 4 + 3] = color[3];
  }

  return { ids, positions, colors, ages, genders, length };
}

function getStatsFromBinary(points: BinaryPoints | null): PopulationStats {
  if (!points || points.length === 0) return EMPTY_STATS;

  let male = 0;
  let female = 0;
  let ageSum = 0;
  let minAge = Number.POSITIVE_INFINITY;
  let maxAge = Number.NEGATIVE_INFINITY;
  const ageBuckets = [
    { label: "0-17", count: 0 },
    { label: "18-34", count: 0 },
    { label: "35-54", count: 0 },
    { label: "55+", count: 0 },
  ];

  for (let index = 0; index < points.length; index += 1) {
    const gender = points.genders[index];
    const age = points.ages[index];

    if (gender === 0) male += 1;
    else female += 1;

    ageSum += age;
    minAge = Math.min(minAge, age);
    maxAge = Math.max(maxAge, age);

    if (age < 18) ageBuckets[0].count += 1;
    else if (age < 35) ageBuckets[1].count += 1;
    else if (age < 55) ageBuckets[2].count += 1;
    else ageBuckets[3].count += 1;
  }

  return {
    total: points.length,
    male,
    female,
    minAge,
    maxAge,
    averageAge: ageSum / points.length,
    ageBuckets,
  };
}

function App() {
  const [metadata, setMetadata] = useState<BackendMetadata | null>(null);
  const [points, setPoints] = useState<BinaryPoints | null>(null);
  const [viewState, setViewState] = useState<MapViewState>(INITIAL_VIEW_STATE);
  const [fps, setFps] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let ignore = false;

    async function loadMetadata() {
      const response = await fetch(`${API_BASE_URL}/api/metadata`);
      if (!response.ok) return;

      const data = (await response.json()) as BackendMetadata;

      if (!ignore) {
        setMetadata(data);
      }
    }

    void loadMetadata();

    return () => {
      ignore = true;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const bounds = getViewportBounds(viewState);
    const timeoutId = window.setTimeout(async () => {
      const params = new URLSearchParams({
        west: bounds.west.toString(),
        south: bounds.south.toString(),
        east: bounds.east.toString(),
        north: bounds.north.toString(),
        limit: MAX_POINTS_PER_REQUEST.toString(),
      });

      setIsLoading(true);
      setError(null);

      try {
        const response = await fetch(`${API_BASE_URL}/api/points?${params}`, {
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Point request failed with ${response.status}`);
        }

        const buffer = await response.arrayBuffer();
        setPoints(decodeBinaryPoints(buffer));
      } catch (requestError) {
        if (!controller.signal.aborted) {
          setError(
            requestError instanceof Error
              ? requestError.message
              : "Unable to load points",
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }, 500);

    return () => {
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [viewState]);

  useEffect(() => {
    let frameId = 0;
    let frames = 0;
    let lastTime = performance.now();

    function measureFps(time: number) {
      frames += 1;

      if (time >= lastTime + 500) {
        setFps(Math.round((frames * 1000) / (time - lastTime)));
        frames = 0;
        lastTime = time;
      }

      frameId = requestAnimationFrame(measureFps);
    }

    frameId = requestAnimationFrame(measureFps);

    return () => cancelAnimationFrame(frameId);
  }, []);

  const globalStats = metadata?.stats ?? EMPTY_STATS;
  const renderedStats = useMemo(() => getStatsFromBinary(points), [points]);

  const layers = useMemo(
    () => [
      new ScatterplotLayer({
        id: "vietnam-population-binary",
        data: {
          length: points?.length ?? 0,
          attributes: {
            getPosition: {
              value: points?.positions,
              size: 2,
            },
            getFillColor: {
              value: points?.colors,
              size: 4,
            },
          },
        },
        pickable: false,
        getRadius: 1,
        radiusMinPixels: getPointMinPixels(viewState.zoom),
        radiusMaxPixels: 4,
      }),
    ],
    [points, viewState.zoom],
  );

  return (
    <main className="map-page">
      <DeckGL
        viewState={viewState}
        controller
        layers={layers}
        onViewStateChange={({ viewState: nextViewState }) => {
          setViewState(nextViewState as MapViewState);
        }}
      >
        <Map mapStyle="https://basemaps.cartocdn.com/gl/positron-gl-style/style.json" />
      </DeckGL>

      <aside className="stats-panel" aria-label="Population render statistics">
        <div className="stats-header">
          <span>Vietnam Population</span>
          <strong>{fps} FPS</strong>
        </div>

        <p className="stats-subtitle">
          Backend binary viewport query {isLoading ? "loading..." : "ready"}
        </p>
        {error ? <p className="stats-error">{error}</p> : null}

        <dl className="stats-grid">
          <div>
            <dt>Rendered</dt>
            <dd>{renderedStats.total.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Global</dt>
            <dd>{globalStats.total.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Visible male</dt>
            <dd>{renderedStats.male.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Visible female</dt>
            <dd>{renderedStats.female.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Avg age</dt>
            <dd>{renderedStats.averageAge.toFixed(1)}</dd>
          </div>
          <div>
            <dt>Min age</dt>
            <dd>{renderedStats.minAge}</dd>
          </div>
          <div>
            <dt>Max age</dt>
            <dd>{renderedStats.maxAge}</dd>
          </div>
        </dl>

        <div className="age-section">
          <h2>Visible Age Groups</h2>
          {renderedStats.ageBuckets.map((bucket) => (
            <div className="age-row" key={bucket.label}>
              <span>{bucket.label}</span>
              <div className="age-bar" aria-hidden="true">
                <span
                  style={{
                    width: renderedStats.total
                      ? `${Math.max((bucket.count / renderedStats.total) * 100, 1)}%`
                      : "0%",
                  }}
                />
              </div>
              <strong>{bucket.count.toLocaleString()}</strong>
            </div>
          ))}
        </div>
      </aside>
    </main>
  );
}

export default App;
