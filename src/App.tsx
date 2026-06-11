import "./App.css";
import { useEffect, useMemo, useState } from "react";
import type { Color, MapViewState } from "@deck.gl/core";
import { DeckGL } from "@deck.gl/react";
import { PolygonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { TileLayer } from "@deck.gl/geo-layers";
import type {
  _Tile2DHeader as Tile2DHeader,
  _TileLoadProps as TileLoadProps,
} from "@deck.gl/geo-layers";
import { Map } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";

const INITIAL_VIEW_STATE: MapViewState = {
  longitude: 106.6297,
  latitude: 16.0471,
  zoom: 5.4,
  pitch: 0,
  bearing: 0,
};

type DataType = {
  id: number;
  latitude: number;
  longitude: number;
  gender: string;
  age: number;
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

type TileMetadata = {
  generatedAt: string;
  source: string;
  minZoom: number;
  maxZoom: number;
  stats: PopulationStats;
};

type TileHighlight = {
  polygon: [number, number][];
};

const MALE_COLOR: Color = [0, 128, 255, 255];
const FEMALE_COLOR: Color = [255, 0, 128, 255];
const TILE_FILL_COLOR: Color = [250, 204, 21, 14];
const TILE_LINE_COLOR: Color = [250, 204, 21, 180];
const TILE_CONFIG = {
  minZoom: 4,
  maxZoom: 12,
  extent: [102, 8, 110, 24] as number[],
  tileSize: 512,
  maxRequests: 12,
  maxCacheSize: 160,
  debounceTime: 80,
} as const;
const EMPTY_STATS = getPopulationStats([]);

function tileXToLongitude(x: number, zoom: number) {
  return (x / 2 ** zoom) * 360 - 180;
}

function tileYToLatitude(y: number, zoom: number) {
  const radians = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** zoom)));
  return (radians * 180) / Math.PI;
}

function getTileHighlight(tile: Tile2DHeader<DataType[]>): TileHighlight {
  const { x, y, z } = tile.index;
  const west = tileXToLongitude(x, z);
  const east = tileXToLongitude(x + 1, z);
  const north = tileYToLatitude(y, z);
  const south = tileYToLatitude(y + 1, z);

  return {
    polygon: [
      [west, north],
      [east, north],
      [east, south],
      [west, south],
    ],
  };
}

function getPointMinPixels(tileZoom: number) {
  if (tileZoom <= 6) return 2.2;
  if (tileZoom <= 8) return 1.6;
  return 1;
}

function getPopulationStats(data: DataType[]): PopulationStats {
  const stats = data.reduce(
    (acc, person) => {
      if (person.gender === "male") {
        acc.male += 1;
      }

      if (person.gender === "female") {
        acc.female += 1;
      }

      acc.ageSum += person.age;
      acc.minAge = Math.min(acc.minAge, person.age);
      acc.maxAge = Math.max(acc.maxAge, person.age);

      if (person.age < 18) acc.ageBuckets[0].count += 1;
      else if (person.age < 35) acc.ageBuckets[1].count += 1;
      else if (person.age < 55) acc.ageBuckets[2].count += 1;
      else acc.ageBuckets[3].count += 1;

      return acc;
    },
    {
      male: 0,
      female: 0,
      ageSum: 0,
      minAge: Number.POSITIVE_INFINITY,
      maxAge: Number.NEGATIVE_INFINITY,
      ageBuckets: [
        { label: "0-17", count: 0 },
        { label: "18-34", count: 0 },
        { label: "35-54", count: 0 },
        { label: "55+", count: 0 },
      ],
    },
  );

  return {
    total: data.length,
    male: stats.male,
    female: stats.female,
    minAge: data.length ? stats.minAge : 0,
    maxAge: data.length ? stats.maxAge : 0,
    averageAge: data.length ? stats.ageSum / data.length : 0,
    ageBuckets: stats.ageBuckets,
  };
}

function App() {
  const [metadata, setMetadata] = useState<TileMetadata | null>(null);
  const [visibleTileData, setVisibleTileData] = useState<DataType[]>([]);
  const [fps, setFps] = useState(0);
  const [showBorder, setShowBorder] = useState<boolean>(true);
  useEffect(() => {
    let ignore = false;

    async function loadTileMetadata() {
      const response = await fetch("/tiles/metadata.json");
      if (!response.ok) return;

      const data = (await response.json()) as TileMetadata;

      if (!ignore) {
        setMetadata(data);
      }
    }

    void loadTileMetadata();

    return () => {
      ignore = true;
    };
  }, []);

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
  const renderedStats = useMemo(
    () => getPopulationStats(visibleTileData),
    [visibleTileData],
  );

  const layers = useMemo(
    () => [
      new TileLayer<DataType[]>({
        id: `vietnam-tile-borders-${showBorder ? "visible" : "hidden"}`,
        data: "/tiles/{z}/{x}/{y}.json",
        minZoom: metadata?.minZoom ?? TILE_CONFIG.minZoom,
        maxZoom: metadata?.maxZoom ?? TILE_CONFIG.maxZoom,
        extent: TILE_CONFIG.extent,
        visible: showBorder,
        pickable: false,
        tileSize: TILE_CONFIG.tileSize,
        maxRequests: TILE_CONFIG.maxRequests,
        maxCacheSize: TILE_CONFIG.maxCacheSize,
        debounceTime: TILE_CONFIG.debounceTime,
        refinementStrategy: "best-available",
        getTileData: () => [],
        renderSubLayers: (props) =>
          new PolygonLayer<TileHighlight>({
            id: `${props.id}-highlight`,
            data: [getTileHighlight(props.tile)],
            pickable: false,
            stroked: showBorder,
            filled: showBorder,
            getPolygon: (d: TileHighlight) => d.polygon,
            getFillColor: TILE_FILL_COLOR,
            getLineColor: TILE_LINE_COLOR,
            lineWidthMinPixels: 1,
          }),
      }),
      new TileLayer<DataType[]>({
        id: "vietnam-population",
        data: "/tiles/{z}/{x}/{y}.json",
        minZoom: metadata?.minZoom ?? TILE_CONFIG.minZoom,
        maxZoom: metadata?.maxZoom ?? TILE_CONFIG.maxZoom,
        extent: TILE_CONFIG.extent,
        pickable: true,
        tileSize: TILE_CONFIG.tileSize,
        maxRequests: TILE_CONFIG.maxRequests,
        maxCacheSize: TILE_CONFIG.maxCacheSize,
        debounceTime: TILE_CONFIG.debounceTime,
        refinementStrategy: "best-available",
        getTileData: async ({ index, signal }: TileLoadProps) => {
          const response = await fetch(
            `/tiles/${index.z}/${index.x}/${index.y}.json`,
            { signal },
          );

          if (!response.ok) return [];
          return (await response.json()) as DataType[];
        },
        onViewportLoad: (tiles: Tile2DHeader<DataType[]>[]) => {
          setVisibleTileData(tiles.flatMap((tile) => tile.content ?? []));
        },
        onTileError: (error) => {
          console.warn("Unable to load population tile", error);
        },
        renderSubLayers: (props) =>
          new ScatterplotLayer<DataType>({
            id: `${props.id}-points`,
            data: props.data,
            pickable: true,
            getPosition: (d: DataType) => [d.longitude, d.latitude],
            getFillColor: (d: DataType) =>
              d.gender === "male" ? MALE_COLOR : FEMALE_COLOR,
            getRadius: 1,
            radiusMinPixels: getPointMinPixels(props.tile.index.z),
            radiusMaxPixels: 4,
          }),
      }),
    ],
    [metadata, showBorder],
  );

  return (
    <main className="map-page">
      <DeckGL
        initialViewState={INITIAL_VIEW_STATE}
        controller
        layers={layers}
        getTooltip={({ object }) => {
          if (!object) return null;

          const person = object as DataType;

          return {
            html: `
              <strong>Person #${person.id}</strong><br />
              Gender: ${person.gender}<br />
              Age: ${person.age}<br />
              Longitude: ${person.longitude.toFixed(4)}<br />
              Latitude: ${person.latitude.toFixed(4)}
            `,
          };
        }}
      >
        <Map mapStyle="https://basemaps.cartocdn.com/gl/positron-gl-style/style.json" />
      </DeckGL>

      <aside className="stats-panel" aria-label="Population render statistics">
        <div className="stats-header">
          <span>Vietnam Population</span>
          <strong>{fps} FPS</strong>
        </div>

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
            <dt>Male</dt>
            <dd>{globalStats.male.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Female</dt>
            <dd>{globalStats.female.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Avg age</dt>
            <dd>{globalStats.averageAge.toFixed(1)}</dd>
          </div>
          <div>
            <dt>Min age</dt>
            <dd>{globalStats.minAge}</dd>
          </div>
          <div>
            <dt>Max age</dt>
            <dd>{globalStats.maxAge}</dd>
          </div>
        </dl>

        <div className="age-section">
          <h2>Age Groups</h2>
          {globalStats.ageBuckets.map((bucket) => (
            <div className="age-row" key={bucket.label}>
              <span>{bucket.label}</span>
              <div className="age-bar" aria-hidden="true">
                <span
                  style={{
                    width: globalStats.total
                      ? `${Math.max((bucket.count / globalStats.total) * 100, 1)}%`
                      : "0%",
                  }}
                />
              </div>
              <strong>{bucket.count.toLocaleString()}</strong>
            </div>
          ))}
        </div>
        <button
          className="border-toggle"
          type="button"
          onClick={() => setShowBorder((current) => !current)}
        >
          {showBorder ? "Hide Border" : "Show Border"}
        </button>
      </aside>
    </main>
  );
}

export default App;
