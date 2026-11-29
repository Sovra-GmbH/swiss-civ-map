// Types + loader for the files written by pipeline/build_hexes.py.

export type Num = number | null;

export interface HexCols {
  q: number[];
  r: number[];
  area_km2: Num[];
  canton: number[];
  gem: number[];
  /** main Gemeinde without lake areas (codes 9000+): a shore hex belongs to its town */
  gem_land?: number[];
  edge: number[];
  elev: Num[];
  elev_max: Num[];
  elev_min: Num[];
  slope: Num[];
  lake: Num[];
  glacier: Num[];
  rock: Num[];
  marsh: Num[];
  vine_tlm: Num[];
  lu_settlement: Num[];
  lu_orchard_vine: Num[];
  lu_arable: Num[];
  lu_meadow: Num[];
  lu_alpine: Num[];
  lu_forest: Num[];
  lu_water: Num[];
  lu_unprod_veg: Num[];
  lu_bare: Num[];
  lu_glacier: Num[];
  /** share of hectares in NOAS04 base category 39, vineyards (latest survey) */
  lu_vineyard: Num[];
  as25: Num[];
  pop: number[];
  lang: number[];
  mont: number[];
  jobs: Num[];
  jobs_s1: Num[];
  jobs_s2: Num[];
  jobs_s3: Num[];
  temp: Num[];
  precip: Num[];
  sun: Num[];
  foehn: Num[];
  agri: number[];
  terrain: number[];
  place: string[];
  peak: string[];
  peak_z: Num[];
  city: number[];
  kw_hydro: Num[];
  kw_solar: Num[];
  kw_wind: Num[];
  kw_biomass: Num[];
  kw_nuclear: Num[];
  kw_other: Num[];
  n_solar: number[];
  n_cableway: number[];
  n_skilift: number[];
  unesco_c: number[];
  unesco_n: number[];
  npark: number[];
  bln: number[];
  ibex: number[];
  n_kgs: number[];
  rail: number[];
  trains: Num[];
  station: string[];
}

export interface Hexes {
  hexSize: number;
  origin: [number, number];
  count: number;
  cols: HexCols;
}

export interface Civ {
  id: number;
  abbr: string;
  name: string;
  pop: number;
  area_km2: number | null;
  jobs: number;
  jobs_s1: number;
  jobs_s2: number;
  jobs_s3: number;
  hexes: number;
  terrain: Record<string, number>;
  kw: Record<string, number>;
  lang_pop: Record<string, number>;
  capitals: string[];
}

export interface City {
  bfs: number;
  name: string;
  canton: number;
  pop: number;
  hex: number;
  capital: number;
  federal: number;
  jobs: number;
  lang: number;
}

export interface Hydro { name: string; hex: number; mw: number; gwh: number; type: string; since: number | null }
export interface Nuclear { name: string; hex: number; mw_net: number; reactors: { name: string; mw_net: number; phase: string }[] }
export interface Cableway { name: string; type: string; len: number | null; dz: number | null; hex: number }

export interface World {
  terrainClasses: string[];
  civs: Civ[];
  cities: City[];
  /** [hexA, hexB, gauge(1 standard, 2 narrow, 3 mixed, 4 funicular), trainsPerDay, ARE passengers/weekday|null] */
  railEdges: [number, number, number, number, number | null][];
  hydro: Hydro[];
  nuclear: Nuclear[];
  cableways: Cableway[];
  wonderNames: Record<"unesco_c" | "unesco_n" | "npark" | "bln" | "ibex", string[]>;
  kgsByHex: Record<string, string[]>;
  gemeinden: Record<string, string>;
}

export interface Meta {
  built: string;
  hexSizeM: number;
  hexAreaKm2: number;
  gtfsDay: string;
  terrainThresholds: Record<string, string>;
  checks: Record<string, unknown>;
}

export async function loadAll(): Promise<{ hexes: Hexes; world: World; meta: Meta }> {
  const get = async <T>(f: string): Promise<T> => {
    const r = await fetch(`data/${f}`);
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
    return (await r.json()) as T;
  };
  const [hexes, world, meta] = await Promise.all([get<Hexes>("hexes.json"), get<World>("world.json"), get<Meta>("meta.json")]);
  return { hexes, world, meta };
}
