import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MapProjectEntries } from "../src/project-map-entries";
import { mapProjectModuleList } from "../src/project-map-view";
import { openMap, project, ranBy, sharedCache, signal } from "./support";

const run = promisify(execFile);
// Run from the project mapped, which does not have tsx: load it by where this package has it.
const tsx = import.meta.resolve("tsx");

const hasGo = (() => {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// Routes in the shapes servers register them: a named handler after middleware, a function written
// in the registration with one nested in it, a const holding a handler, decorated controller
// methods, and one health route in each of two services. A test registers a route of its own; a
// mini-program registers pages, one in a subpackage, and code the map does not read sits beside.
const FILES = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { strict: true, experimentalDecorators: true },
    include: ["src", "services", "miniprogram"],
  }),
  "src/orders/service.ts":
    "export function listOrders() { return []; }\nexport function saveOrder() { return 1; }\n",
  "src/orders/routes.ts": `import { listOrders, saveOrder } from "./service";
declare const router: { get(path: string, ...h: unknown[]): void; post(path: string, ...h: unknown[]): void };
function auth() {}
export function list() { return listOrders(); }
router.get("/orders", auth, list);
router.post("/orders", auth, async () => {
  saveOrder();
  [1].map(() => listOrders());
});
export const show = async () => listOrders();
router.get("/orders/:id", show);
`,
  "src/users/controller.ts": `declare function Controller(path: string): ClassDecorator;
declare function Get(path?: string): MethodDecorator;
declare function find(): number;
@Controller("users")
export class UsersController {
  @Get(":id")
  show() { return find(); }
}
`,
  "services/a/server.ts":
    'declare const app: { get(path: string, h: unknown): void };\nfunction ok() { return 1; }\napp.get("/health", ok);\nexport {};\n',
  "services/b/server.ts":
    'declare const app: { get(path: string, h: unknown): void };\nfunction ok() { return 2; }\napp.get("/health", ok);\nexport {};\n',
  "src/orders/routes.test.ts":
    'declare const router: { get(path: string, h: unknown): void };\nfunction mock() { return 1; }\nrouter.get("/mock", mock);\n',
  "miniprogram/app.json": JSON.stringify({
    pages: ["pages/home/home"],
    subPackages: [{ root: "shop", pages: ["pages/cart"] }],
  }),
  "miniprogram/pages/home/home.ts": "declare function Page(options: unknown): void;\nPage({});\n",
  "miniprogram/pages/home/home.wxml": "<view>home</view>\n",
  "miniprogram/shop/pages/cart.ts": "declare function Page(options: unknown): void;\nPage({});\n",
  "legacy/app.json": "{ pages: [",
  "web/Orders.vue": "<template><div /></template>\n",
  "legacy/report.php": "<?php echo 1;\n",
  "src/broken.ts": "export function broken( {\n",
  "README.md": "# app\n",
};

test("the project's entries are its routes and pages by module, with the files the map cannot read", async () => {
  const { root } = await project(FILES);
  const map = await openMap(root);
  let listed: MapProjectEntries;
  try {
    listed = await map.entries(signal());
  } finally {
    await map.close();
  }
  const entries = Object.fromEntries(
    listed.entries.map(({ id, ...entry }) => [
      id,
      `${entry.kind} ${entry.module} ${entry.file}:${entry.line} ${entry.name}`.trim(),
    ]),
  );
  assert.deepEqual(entries, {
    // The handler is given last, after the middleware.
    "GET /orders": "route src/orders src/orders/routes.ts:4 list",
    // A function written in the registration has no name; the one nested in it is not the handler.
    "POST /orders": "route src/orders src/orders/routes.ts:6",
    "GET /orders/:id": "route src/orders src/orders/routes.ts:10 show",
    "GET /users/:id": "route src/users src/users/controller.ts:6 UsersController.show",
    // Two services register the same route: their files tell them apart.
    "GET /health @ services/a/server.ts": "route services/a services/a/server.ts:2 ok",
    "GET /health @ services/b/server.ts": "route services/b services/b/server.ts:2 ok",
    "pages/home/home": "page miniprogram/pages/home miniprogram/pages/home/home.ts:1",
    "shop/pages/cart": "page miniprogram/shop/pages miniprogram/shop/pages/cart.ts:1",
  });
  assert.ok(
    listed.entries.every((entry) => entry.certain),
    "every route and page listed is an entry",
  );
  for (const { module } of listed.entries)
    assert.ok(
      listed.modules.some((known) => known.path === module),
      `${module} is a module listed`,
    );
  assert.deepEqual(listed.unanalyzed, [
    "legacy/app.json",
    "legacy/report.php",
    "src/broken.ts",
    "web/Orders.vue",
  ]);
});

test("a module holding too many entries is split into its subdirectories, past the overview's limit", () => {
  // More top-level directories than the overview shows modules: it leaves api/modules whole.
  const files = [
    ...Array.from({ length: 45 }, (_, index) => `d${String(index).padStart(2, "0")}/main.ts`),
    "api/modules/orders/routes.ts",
    "api/modules/users/routes.ts",
  ].map((path) => ({ path, state: "TEXT" as const, byteLength: 1 }));
  const directories = (crowded?: (holds: (path: string) => boolean) => boolean) =>
    mapProjectModuleList(files, crowded)
      .modules.map((module) => module.directory)
      .filter((directory) => directory.startsWith("api"));
  assert.deepEqual(directories(), ["api/modules"]);
  assert.deepEqual(
    directories(
      (holds) => holds("api/modules/orders/routes.ts") && holds("api/modules/users/routes.ts"),
    ),
    ["api/modules/orders", "api/modules/users"],
  );
});

test("a function given to a registration that registers routes in it groups them, and is no entry", {
  skip: !hasGo,
}, async () => {
  const { root } = await project({
    "go.mod": "module example.com/app\n\ngo 1.24\n",
    "web/serve.go": `package web

type Router struct{}

func (r *Router) Route(path string, build func(r *Router)) {}
func (r *Router) Get(path string, h func())                {}

func show() {}

func Serve(router *Router) {
	router.Route("/admin", func(r *Router) {
		r.Get("/users", show)
	})
}
`,
  });
  const map = await openMap(root);
  try {
    const { entries } = await map.entries(signal());
    assert.deepEqual(
      entries.map((entry) => `${entry.id} ${entry.file}:${entry.line} ${entry.name}`),
      ["GET /admin/users web/serve.go:8 show"],
    );
  } finally {
    await map.close();
  }
});

test("Python routes are listed by the functions their decorators map", async () => {
  const { root } = await project({
    "app/orders.py": `from fastapi import APIRouter

router = APIRouter(prefix="/orders")


@router.get("/{id}")
def show(id: int):
    return {}


@router.post("")
async def create():
    return {}
`,
  });
  const map = await openMap(root);
  try {
    const { entries } = await map.entries(signal());
    assert.deepEqual(
      entries.map((entry) => `${entry.id} ${entry.module} ${entry.name}`),
      ["GET /orders/{id} app show", "POST /orders app create"],
    );
  } finally {
    await map.close();
  }
});

test("layermap entries --json prints only the JSON on stdout, in the list's own version", async () => {
  const { root } = await project(FILES);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const { stdout } = await run(process.execPath, ["--import", tsx, cli, "entries", "--json"], {
    cwd: root,
    env: { ...process.env, LAYERMAP_CACHE: sharedCache },
  });
  const data = JSON.parse(stdout) as MapProjectEntries & { layermap: unknown };
  assert.equal(data.version, 1);
  assert.deepEqual(data.layermap, await ranBy(root));
  assert.equal(data.entries.length, 8);
  assert.equal(data.unanalyzed.length, 4);
});
