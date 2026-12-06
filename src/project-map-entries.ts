import path from "node:path";
import type { CodeIndexStore } from "./code-index-store";
import type { ProjectEvidenceRevisionFileEntryV1 } from "./core";
import { mapRouteRelations } from "./project-map-clients";
import { mapCodePath } from "./project-map-language";
import { mapSqlPath } from "./project-map-language-sql";
import { miniprogramPages } from "./project-map-miniprogram";
import { type MapObject, type MapRelation, mapTestPath } from "./project-map-types";
import { type MapModule, mapProjectModuleList } from "./project-map-view";
import { MapViewGraph } from "./project-map-view-graph";
import { mayHoldEvidencePath } from "./source-scope";

// The ways into a project's code, listed whole for a program that lays them out by module: the
// routes the map found registered and the pages of WeChat mini-programs, each in the module of the
// overview its code lies in, and the files where the map cannot see whether there are any. Pages
// of web frontends, commands and jobs are not listed.

/** The shape of the list: a reader of another shape refuses it. */
export const MAP_ENTRIES_VERSION = 1;

export type MapEntry = Readonly<{
  /**
   * The same each time the same code is listed: a route's label ("POST /orders"), a page's route
   * ("pages/home/home"); followed by " @ " and the entry's file where entries in two files share it.
   */
  id: string;
  kind: "route" | "page";
  /** Whether the code is surely an entry point: every one listed now is. */
  certain: boolean;
  /** The module, by its path in `modules`. */
  module: string;
  /**
   * Where the entry's code is: a route's handler where the map links one (its name, or none for a
   * function written in the registration), else the code registering it; a page's script.
   */
  file: string;
  name: string;
  line: number;
}>;

export type MapProjectEntries = Readonly<{
  version: typeof MAP_ENTRIES_VERSION;
  /**
   * The modules of the overview, those holding more than 30 entries split into their
   * subdirectories, by path: a directory, or "dir/*" for the files directly in one whose
   * subdirectories are modules of their own.
   */
  modules: readonly Readonly<{ path: string; name: string }>[];
  entries: readonly MapEntry[];
  /**
   * Files that may hold entry points the map does not see: code of a language it does not read
   * (Vue and Svelte components, PHP, Ruby, Kotlin …), code it could not parse or read, and a
   * mini-program's app.json that does not parse.
   */
  unanalyzed: readonly string[];
}>;

// Source code of languages the map does not read in which servers register routes, or frontends
// write pages. A map holds none of most of them, so they are looked for among the project's files.
const UNREAD_SOURCE =
  /\.(?:vue|svelte|astro|php|rb|kt|kts|scala|groovy|cs|fs|rs|dart|ex|exs|erl|clj|cljs|lua|pl|pm)$/iu;
// File states the map read nothing of, though they may be code.
const UNREAD_STATES = new Set(["TOO_LARGE", "NOT_READABLE"]);
// Scripts a mini-program page runs, by the extensions its build reads.
const PAGE_SCRIPTS = ["ts", "js"];
// Entries a module of the list holds before it is split into its subdirectories, so that a reader
// taking one module at a time takes a part of the project, not most of it.
const ENTRIES_PER_MODULE = 30;

const modulePath = (module: MapModule) =>
  !module.direct ? module.directory : module.directory === "." ? "*" : `${module.directory}/*`;

type Located = Readonly<{ file: string; line: number; name: string }>;

// Code that runs when called: a function or method, or a value holding one
// (const list = async () => …).
const executes = (object: MapObject) =>
  object.kind === "FUNCTION" ||
  object.kind === "METHOD" ||
  (object.execution !== undefined && object.execution !== "MODULE");

// A declaration that runs when called, as a handler does: code that does, or a value a wrapper made
// of a function written in it (const list = asyncHandler(async () => …)).
const runs = (object: MapObject, graph: MapViewGraph) =>
  executes(object) ||
  (object.kind === "VARIABLE" &&
    graph.children(object.id).some((child) => executes(graph.object(child))));

/**
 * The handler a route's relations in one file register. A decorator maps the declaration it is on.
 * A registration references its handler, a declaration or a function written in it, directly or
 * through a wrapper, and gives it last, after any middleware. Of those, the outermost given last,
 * as what a handler written in the registration references carries the route too. Undefined when
 * the map links none.
 */
function handlerOf(relations: readonly MapRelation[], graph: MapViewGraph): MapObject | undefined {
  const decorated = relations.find((relation) => relation.kind === "DECORATED_BY");
  if (decorated) return graph.object(decorated.from);
  const given = new Map<string, { object: MapObject; start: number; end: number }>();
  for (const relation of relations) {
    if (relation.kind !== "REFERENCES" || !relation.to) continue;
    const object = graph.object(relation.to);
    if (
      !runs(object, graph) ||
      object.contextRole === "DEPENDENCY" ||
      mapTestPath(object.anchor.path)
    )
      continue;
    given.set(object.id, { object, start: relation.anchor.start, end: relation.anchor.end });
  }
  const candidates = [...given.values()];
  return candidates
    .filter(
      (inner) =>
        !candidates.some(
          (outer) => outer !== inner && outer.start <= inner.start && inner.end <= outer.end,
        ),
    )
    .sort((left, right) => right.start - left.start)[0]?.object;
}

/** Each route the map found registered outside the tests, where its handler is. */
function routes(store: CodeIndexStore, version: string): (Located & { route: string })[] {
  const graph = new MapViewGraph(store, version);
  const registered = new Map<string, MapRelation[]>();
  // Where the relations carrying each route are in each file.
  const sites = new Map<string, { route: string; start: number }[]>();
  for (const { route, relation } of mapRouteRelations(store, version)) {
    const file = relation.anchor.path;
    if (mapTestPath(file)) continue;
    const key = `${route}\u0000${file}`;
    const together = registered.get(key) ?? [];
    together.push(relation);
    registered.set(key, together);
    const inFile = sites.get(file) ?? [];
    inFile.push({ route, start: relation.anchor.start });
    sites.set(file, inFile);
  }
  // A function given to a registration that registers other routes in it groups them under its
  // path (router.Route("/admin", func(r) { r.Get("/users", show) })): they are the entries.
  const groups = ({ anchor }: MapObject, route: string) =>
    (sites.get(anchor.path) ?? []).some(
      (site) => site.route !== route && anchor.start <= site.start && site.start < anchor.end,
    );
  const found = new Map<string, Located & { route: string }>();
  for (const [key, relations] of registered) {
    const route = key.slice(0, key.indexOf("\u0000"));
    const handler = handlerOf(relations, graph);
    if (handler && groups(handler, route)) continue;
    const located: Located = handler
      ? {
          file: handler.anchor.path,
          line: handler.anchor.startLine,
          name: graph.isAddressable(handler) ? graph.qualifiedName(handler.id) : "",
        }
      : {
          file: key.slice(key.indexOf("\u0000") + 1),
          line: Math.min(...relations.map((relation) => relation.anchor.startLine)),
          name: "",
        };
    // Registrations in two files of one handler are one entry.
    const at = `${route}\u0000${located.file}`;
    const known = found.get(at);
    if (!known || located.line < known.line) found.set(at, { route, ...located });
  }
  return [...found.values()];
}

/**
 * The project's entry points by module, and where the map cannot see any: `project` is every file
 * of the project, those of kinds the map does not hold too.
 */
export async function mapProjectEntries(
  store: CodeIndexStore,
  version: string,
  project: readonly string[],
  read: (entry: ProjectEvidenceRevisionFileEntryV1) => Promise<string>,
): Promise<MapProjectEntries> {
  const files = store.listEntries(version);
  const inventory = new Set(files.map((entry) => entry.path));
  const unanalyzed = new Set<string>();

  const listed: (Located & { id: string; kind: MapEntry["kind"] })[] = routes(store, version).map(
    ({ route, ...located }) => ({ id: route, kind: "route", ...located }),
  );
  for (const entry of files) {
    if (path.posix.basename(entry.path) !== "app.json" || mapTestPath(entry.path)) continue;
    if (entry.state !== "TEXT") continue;
    const pages = miniprogramPages(await read(entry));
    if (!pages) unanalyzed.add(entry.path);
    const root = path.posix.dirname(entry.path);
    for (const page of pages ?? []) {
      const base = path.posix.join(root, page);
      const file = [
        ...PAGE_SCRIPTS.map((extension) => `${base}.${extension}`),
        `${base}.wxml`,
      ].find((candidate) => inventory.has(candidate));
      if (file) listed.push({ id: page, kind: "page", file, line: 1, name: "" });
    }
  }

  const { modules, moduleOf } = mapProjectModuleList(
    files,
    (holds) => listed.filter((entry) => holds(entry.file)).length > ENTRIES_PER_MODULE,
  );
  // Entries in two files that would share an identifier are told apart by their files.
  const sharing = new Map<string, number>();
  for (const { id } of listed) sharing.set(id, (sharing.get(id) ?? 0) + 1);
  const entries: MapEntry[] = listed
    .map(({ id, kind, file, line, name }) => {
      const module = moduleOf(file);
      return {
        id: (sharing.get(id) ?? 0) > 1 ? `${id} @ ${file}` : id,
        kind,
        certain: true,
        module: module ? modulePath(module) : path.posix.dirname(file),
        file,
        name,
        line,
      };
    })
    .sort(
      (left, right) =>
        compare(left.file, right.file) || left.line - right.line || compare(left.id, right.id),
    );

  // Code of the languages the map reads that it did not, and code of those it does not read.
  const code = (file: string) => mapCodePath(file) && !mapSqlPath(file);
  for (const entry of files)
    if (UNREAD_STATES.has(entry.state) && code(entry.path) && !mapTestPath(entry.path))
      unanalyzed.add(entry.path);
  for (const row of store.database
    .prepare(`SELECT path FROM project_map_objects NOT INDEXED
      WHERE version_ref = ? AND kind = 'FILE' AND json_extract(object_json, '$.parsing') = 'NOT_PARSED'`)
    .all(version)) {
    const file = String(row.path);
    if (code(file) && !mapTestPath(file)) unanalyzed.add(file);
  }
  for (const file of project)
    if (UNREAD_SOURCE.test(file) && !mapTestPath(file) && mayHoldEvidencePath(file))
      unanalyzed.add(file);

  return {
    version: MAP_ENTRIES_VERSION,
    modules: modules.map((module) => ({
      path: modulePath(module),
      name: module.direct ? modulePath(module) : path.posix.basename(module.directory),
    })),
    entries,
    unanalyzed: [...unanalyzed].sort(compare),
  };
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
