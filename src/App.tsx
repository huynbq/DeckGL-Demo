import "./App.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { WebMercatorViewport } from "@deck.gl/core";
import type { MapViewState } from "@deck.gl/core";
import { DeckGL } from "@deck.gl/react";
import { ScatterplotLayer } from "@deck.gl/layers";
import { Map } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000";

const INITIAL_VIEW_STATE: MapViewState = {
  longitude: 106.6297,
  latitude: 16.0471,
  zoom: 5.4,
  pitch: 0,
  bearing: 0,
};

type Bounds = {
  west: number;
  south: number;
  east: number;
  north: number;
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
  bounds: Bounds;
  stats: {
    total: number;
    male: number;
    female: number;
    minAge: number | null;
    maxAge: number | null;
    averageAge: number | null;
  };
};

type SelectedData = {
  ids: BigUint64Array;
  positions: Float32Array;
  colors: Uint8Array;
  ages: Uint8Array;
  genders: Uint8Array;
  densities: Uint32Array;
  weights: Float32Array;
  count: number;
};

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

function getStatsFromSelected(data: SelectedData | null): PopulationStats {
  if (!data || data.count === 0) return EMPTY_STATS;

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

  for (let i = 0; i < data.count; i++) {
    const gender = data.genders[i];
    const age = data.ages[i];

    if (gender === 0) male++;
    else female++;

    ageSum += age;
    minAge = Math.min(minAge, age);
    maxAge = Math.max(maxAge, age);

    if (age < 18) ageBuckets[0].count++;
    else if (age < 35) ageBuckets[1].count++;
    else if (age < 55) ageBuckets[2].count++;
    else ageBuckets[3].count++;
  }

  return {
    total: data.count,
    male,
    female,
    minAge,
    maxAge,
    averageAge: ageSum / data.count,
    ageBuckets,
  };
}

function App() {
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const lastAppliedRequestId = useRef(0);

  const [metadata, setMetadata] = useState<BackendMetadata | null>(null);
  const [viewState, setViewState] = useState<MapViewState>(INITIAL_VIEW_STATE);
  const [fps, setFps] = useState(0);
  const [loadingProgress, setLoadingProgress] = useState({
    loaded: 0,
    total: 0,
  });
  const [isReady, setIsReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedData, setSelectedData] = useState<SelectedData | null>(null);

  useEffect(() => {
    const worker = new Worker(
      new URL("./populationWorker.ts", import.meta.url),
      { type: "module" },
    );
    workerRef.current = worker;

    worker.onmessage = (event) => {
      const msg = event.data;

      if (msg.type === "progress") {
        setLoadingProgress({ loaded: msg.loaded, total: msg.total });
      } else if (msg.type === "ready") {
        setIsReady(true);
        setLoadingProgress({ loaded: msg.loaded, total: msg.total });
      } else if (msg.type === "selection") {
        if (msg.requestId > lastAppliedRequestId.current) {
          lastAppliedRequestId.current = msg.requestId;
          setSelectedData({
            ids: msg.ids,
            positions: msg.positions,
            colors: msg.colors,
            ages: msg.ages,
            genders: msg.genders,
            densities: msg.densities,
            weights: msg.weights,
            count: msg.count,
          });
        }
      } else if (msg.type === "error") {
        setError(msg.message);
      }
    };

    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    let ignore = false;

    async function init() {
      const response = await fetch(`${API_BASE_URL}/api/metadata`);
      if (!response.ok || ignore) return;

      const data = (await response.json()) as BackendMetadata;
      setMetadata(data);
      setLoadingProgress({ loaded: 0, total: data.stats.total });

      if (
        workerRef.current &&
        data.bounds.west !== null &&
        data.bounds.south !== null &&
        data.bounds.east !== null &&
        data.bounds.north !== null
      ) {
        workerRef.current.postMessage({
          type: "init",
          apiUrl: API_BASE_URL,
          total: data.stats.total,
          bounds: data.bounds,
        });
      }
    }

    init();

    return () => {
      ignore = true;
    };
  }, []);

  useEffect(() => {
    if (!isReady || !workerRef.current) return;

    const timeoutId = setTimeout(() => {
      const bounds = getViewportBounds(viewState);
      const requestId = ++requestIdRef.current;

      workerRef.current!.postMessage({
        type: "select",
        requestId,
        bounds,
        zoom: viewState.zoom,
        width: window.innerWidth,
        height: window.innerHeight,
      });
    }, 250);

    return () => clearTimeout(timeoutId);
  }, [viewState, isReady]);

  useEffect(() => {
    let frameId = 0;
    let frames = 0;
    let lastTime = performance.now();

    function measureFps(time: number) {
      frames++;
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
  const renderedStats = useMemo(
    () => getStatsFromSelected(selectedData),
    [selectedData],
  );

  const layers = useMemo(
    () => [
      new ScatterplotLayer({
        id: "vietnam-population-local",
        data: {
          length: selectedData?.count ?? 0,
          attributes: {
            getPosition: {
              value: selectedData?.positions ?? new Float32Array(),
              size: 2,
            },
            getFillColor: {
              value: selectedData?.colors ?? new Uint8Array(),
              size: 4,
            },
          },
        },
        pickable: true,
        getRadius: 1,
        radiusMinPixels: getPointMinPixels(viewState.zoom),
        radiusMaxPixels: 4,
      }),
    ],
    [selectedData, viewState.zoom],
  );

  const loadingPct =
    loadingProgress.total > 0
      ? Math.round((loadingProgress.loaded / loadingProgress.total) * 100)
      : 0;

  return (
    <main className="map-page">
      <DeckGL
        viewState={viewState}
        controller
        layers={layers}
        getTooltip={({ index }) => {
          if (!selectedData || index < 0 || index >= selectedData.count) {
            return null;
          }

          const lon = selectedData.positions[index * 2];
          const lat = selectedData.positions[index * 2 + 1];
          const gender = selectedData.genders[index] === 0 ? "Male" : "Female";
          const density = selectedData.densities[index];
          const densityWeight = selectedData.weights[index];

          return {
            html: `
              <strong>Citizen #${selectedData.ids[index].toString()}</strong><br />
              Gender: ${gender}<br />
              Age: ${selectedData.ages[index]}<br />
              Cell density: ${density.toLocaleString()} people<br />
              Density weight: ${densityWeight.toFixed(2)}<br />
              Lon: ${lon.toFixed(5)}<br />
              Lat: ${lat.toFixed(5)}
            `,
          };
        }}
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
          {isReady
            ? "Local worker density sampling"
            : loadingProgress.total > 0
              ? `Loading chunks ${loadingPct}%`
              : "Connecting to backend..."}
        </p>
        {error ? <p className="stats-error">{error}</p> : null}

        {!isReady && loadingProgress.total > 0 && (
          <div className="loading-bar-container">
            <div
              className="loading-bar"
              style={{ width: `${loadingPct}%` }}
            />
            <span className="loading-text">
              {loadingProgress.loaded.toLocaleString()} /{" "}
              {loadingProgress.total.toLocaleString()}
            </span>
          </div>
        )}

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
