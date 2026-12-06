import {
  type Identifier,
  isCallExpression,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";
import type { Symbol as CompilerSymbol, Project } from "typescript/unstable/async";
import { mapSymbolTarget } from "./project-map-resolution";
import {
  joinRoute,
  mapMountCall,
  mapMountPath,
  mapRegistrationRouter,
  mapRouterName,
  mapRouterPrefix,
} from "./project-map-routes";
import { mapTestPath } from "./project-map-types";
import { mapRelativePath } from "./project-map-virtual-files";

// Routers mounted under a path by other code than registers routes on them, as an Express app
// mounts the router another module exports: app.use("/admin", adminRouter). That path, after the
// one the app is mounted under in turn, prefixes every route registered on the router, in any
// file. Mounts are looked for in the project's code outside the tests, and the names they are given
// followed through the compiler to what they declare. A router mounted under several paths gets
// none: a route's label holds one.

const CODE = /\.[cm]?[jt]sx?$/u;

type Mount = Readonly<{ receiver: Node; path: string }>;

// A declaration, by where it is: the same one, whether its name is used in its module, exported
// or imported elsewhere.
const declarationOf = (symbol: CompilerSymbol) => {
  const [handle] = symbol.declarations;
  return handle && `${handle.path}#${handle.index}`;
};

export class MapRouterMounts {
  // The mounts of each declaration a mount is given a name of.
  private index?: Promise<ReadonlyMap<string, readonly Mount[]>>;
  // The prefix mounts give the routes registered on each declaration; undefined where they do not
  // tell one.
  private readonly prefixes = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly project: Project | undefined,
    private readonly owned: ReadonlySet<string>,
    /** A path argument's text, as a constant may give it. */
    private readonly fold: (node: Node) => Promise<string | undefined>,
  ) {}

  /**
   * The prefixes mounts give the routers a file's registrations are on, by the names they reach
   * them through. Without the compiler, there are none.
   */
  async file(
    file: SourceFile,
    registered: ReadonlyMap<Node, string>,
  ): Promise<ReadonlyMap<Node, string>> {
    const mounted = new Map<Node, string>();
    if (!this.project) return mounted;
    const names: Identifier[] = [];
    const computed = { registered, mounted };
    const visit = (node: Node) => {
      if (isCallExpression(node)) {
        const name = mapRegistrationRouter(node, computed);
        if (name) names.push(name);
      }
      node.forEachChild((child) => {
        visit(child);
      });
    };
    visit(file);
    if (!names.length || !(await this.mounts()).size) return mounted;
    const declarations = await this.declarations(names);
    // One at a time: a prefix waits for the one of the router mounting it.
    for (const [at, name] of names.entries()) {
      const declaration = declarations[at];
      const prefix = declaration && (await this.prefix(declaration, new Set()));
      if (prefix) mounted.set(name, prefix);
    }
    return mounted;
  }

  private mounts(): Promise<ReadonlyMap<string, readonly Mount[]>> {
    this.index ??= this.scan();
    return this.index;
  }

  // The mounts in the project's code outside the tests, by the declarations of the names given.
  private async scan(): Promise<ReadonlyMap<string, readonly Mount[]>> {
    const project = this.project as Project;
    const index = new Map<string, Mount[]>();
    const names = (await project.program.getSourceFileNames()).filter((name) => {
      const relative = mapRelativePath(name);
      return (
        relative !== undefined &&
        this.owned.has(relative) &&
        CODE.test(relative) &&
        !mapTestPath(relative)
      );
    });
    const found: NonNullable<ReturnType<typeof mapMountCall>>[] = [];
    const visit = (node: Node) => {
      if (isCallExpression(node)) {
        const mount = mapMountCall(node);
        if (mount) found.push(mount);
      }
      node.forEachChild((child) => {
        visit(child);
      });
    };
    for (let start = 0; start < names.length; start += 16)
      for (const file of await Promise.all(
        names.slice(start, start + 16).map((name) => project.program.getSourceFile(name)),
      ))
        if (file) visit(file);
    for (const { path: argument, receiver, routers } of found) {
      const path = mapMountPath(await this.fold(argument));
      if (path === undefined) continue;
      for (const declaration of await this.declarations(routers)) {
        if (!declaration) continue;
        const mounts = index.get(declaration) ?? [];
        mounts.push({ receiver, path });
        index.set(declaration, mounts);
      }
    }
    return index;
  }

  // What each name declares, through imports.
  private async declarations(names: readonly Identifier[]): Promise<(string | undefined)[]> {
    const project = this.project as Project;
    const symbols = await project.checker.getSymbolAtLocation(names);
    return Promise.all(
      symbols.map(
        async (symbol) => symbol && declarationOf(await mapSymbolTarget(project, symbol)),
      ),
    );
  }

  // The prefix of the routes registered on a declaration: the path of each mount of it, after the
  // prefix of the router mounting it. "" for one not mounted; undefined for one mounted under
  // different paths, or within itself.
  private prefix(declaration: string, within: ReadonlySet<string>): Promise<string | undefined> {
    if (within.has(declaration)) return Promise.resolve(undefined);
    const known = this.prefixes.get(declaration);
    if (known) return known;
    const result = (async () => {
      const mounts = (await this.mounts()).get(declaration);
      if (!mounts) return "";
      const inner = new Set([...within, declaration]);
      const prefixes = new Set<string>();
      for (const { receiver, path } of mounts) {
        const name = mapRouterName(receiver);
        const [above] = name ? await this.declarations([name]) : [];
        const prefix = above ? await this.prefix(above, inner) : "";
        if (prefix === undefined) return undefined;
        const mounted = new Map<Node, string>(name && prefix ? [[name, prefix]] : []);
        prefixes.add(joinRoute(mapRouterPrefix(receiver, mounted), path));
      }
      return prefixes.size === 1 ? [...prefixes][0] : undefined;
    })();
    this.prefixes.set(declaration, result);
    return result;
  }
}
