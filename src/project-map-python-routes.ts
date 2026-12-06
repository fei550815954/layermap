import { type Declaration, DeclarationType } from "pyright-internal/analyzer/declaration";
import { ParseTreeWalker } from "pyright-internal/analyzer/parseTreeWalker";
import type { Uri } from "pyright-internal/common/uri/uri";
import {
  type AssignmentNode,
  type CallNode,
  type MemberAccessNode,
  type NameNode,
  type ParseNode,
  ParseNodeType,
  type StringListNode,
  type StringNode,
  type TypeAnnotationNode,
} from "pyright-internal/parser/parseNodes";
import { mapTestPath } from "./project-map-types";

// The prefixes of Python routers: the one the call making a router gives it, as
// APIRouter(prefix="/v1") and Blueprint("admin", __name__, url_prefix="/admin") do, after those of
// the routers including it, as a FastAPI app includes the router of another module:
// app.include_router(orders.router, prefix="/api"). Includes are looked for in the project's
// modules outside the tests, and the routers they are given followed to their declarations through
// imports. A router included under several paths, or under one the code does not spell out, gets
// its own prefix alone: a route's label holds one.

/** A route path: a string literal, including the empty path a route at its router's prefix uses. */
export function routeText(node: ParseNode | undefined): string | undefined {
  if (node?.nodeType !== ParseNodeType.StringList) return undefined;
  const parts = (node as StringListNode).d.strings;
  if (!parts.every((part) => part.nodeType === ParseNodeType.String)) return undefined;
  const value = parts.map((part) => (part as StringNode).d.value).join("");
  return value.length <= 256 ? value : undefined;
}

/** A path joined to the prefix it is registered under, with one slash between them. */
export function joinRoute(prefix: string, path: string): string {
  const joined = !prefix
    ? path
    : !path
      ? prefix
      : `${prefix.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
  return joined.startsWith("/") || joined.startsWith("$") ? joined : `/${joined}`;
}

// Prefixes joined, none of them adding a slash where there is no path.
const join = (prefix: string, path: string) =>
  !prefix ? path : !path ? prefix : joinRoute(prefix, path);

type Include = Readonly<{ receiver: ParseNode; prefix: string | undefined }>;

export class PythonRouters {
  // The includes of each router declaration, by where it is declared.
  private readonly includes = new Map<string, Include[]>();
  // The prefix includes give each router declaration's routes; undefined where they do not tell one.
  private readonly included = new Map<string, string | undefined>();

  constructor(
    /** The declarations a name refers to, with imports followed. */
    private readonly declarations: (name: NameNode) => Declaration[],
    private readonly pathOf: (uri: Uri) => string | undefined,
    modules: readonly Readonly<{ path: string; tree: ParseNode }>[],
  ) {
    const found: CallNode[] = [];
    const walker = new (class extends ParseTreeWalker {
      override visitCall(node: CallNode) {
        const callee = node.d.leftExpr;
        if (
          callee.nodeType === ParseNodeType.MemberAccess &&
          (callee as MemberAccessNode).d.member.d.value === "include_router"
        )
          found.push(node);
        return true;
      }
    })();
    for (const { path, tree } of modules) if (!mapTestPath(path)) walker.walk(tree);
    for (const call of found) {
      const router =
        call.d.args.find((argument) => argument.d.name?.d.value === "router") ??
        call.d.args.find((argument) => !argument.d.name);
      const declared = router && this.router(router.d.valueExpr);
      if (!declared) continue;
      const given = call.d.args.find((argument) => argument.d.name?.d.value === "prefix");
      const include = {
        receiver: (call.d.leftExpr as MemberAccessNode).d.leftExpr,
        prefix: given ? this.path(given.d.valueExpr) : "",
      };
      this.includes.set(declared, [...(this.includes.get(declared) ?? []), include]);
    }
  }

  /**
   * The prefix of the routes registered on the router a name refers to: its own, after the one
   * includes give it.
   */
  prefix(name: NameNode): string {
    return this.of(name, new Set()) ?? this.own(name);
  }

  // A router's prefix, its includes' first; undefined where they do not tell one.
  private of(expression: ParseNode, within: ReadonlySet<string>): string | undefined {
    const declared = this.router(expression);
    const included = declared === undefined ? "" : this.includedIn(declared, within);
    return included === undefined ? undefined : join(included, this.own(expression));
  }

  // The prefix includes give the routes of a router declaration: the path of each include, after
  // the prefix of the router including it. "" for one not included.
  private includedIn(declared: string, within: ReadonlySet<string>): string | undefined {
    if (within.has(declared)) return undefined;
    if (this.included.has(declared)) return this.included.get(declared);
    const inner = new Set([...within, declared]);
    const prefixes = new Set<string | undefined>();
    for (const { receiver, prefix } of this.includes.get(declared) ?? []) {
      const above = this.of(receiver, inner);
      prefixes.add(above === undefined || prefix === undefined ? undefined : join(above, prefix));
    }
    const [only] = prefixes;
    const result = prefixes.size === 0 ? "" : prefixes.size === 1 ? only : undefined;
    this.included.set(declared, result);
    return result;
  }

  // The prefix the call making a router gives it.
  private own(expression: ParseNode): string {
    const made = this.assigned(expression);
    if (made?.nodeType !== ParseNodeType.Call) return "";
    const given = (made as CallNode).d.args.find((argument) => {
      const keyword = argument.d.name?.d.value;
      return keyword === "prefix" || keyword === "url_prefix";
    });
    return (given && this.path(given.d.valueExpr)) ?? "";
  }

  // The path an expression gives: a string literal, or a name or attribute assigned one, as
  // settings.API_V1_STR is in a settings class.
  private path(expression: ParseNode, depth = 0): string | undefined {
    const text = routeText(expression);
    if (text !== undefined || depth > 4) return text;
    const value = this.assigned(expression);
    return value && this.path(value, depth + 1);
  }

  // The one declaration in the project of what a name or attribute refers to, by where it is.
  private router(expression: ParseNode): string | undefined {
    const declaration = this.declaration(expression);
    const path = declaration && this.pathOf(declaration.uri);
    return path === undefined ? undefined : `${path}:${declaration?.node.start}`;
  }

  // The value a name or attribute is assigned where it is declared, when it is declared once:
  // APIRouter(…) of router = APIRouter(…).
  private assigned(expression: ParseNode): ParseNode | undefined {
    const declaration = this.declaration(expression);
    if (declaration?.type !== DeclarationType.Variable) return undefined;
    let target = declaration.node;
    let parent = target.parent;
    if (
      parent?.nodeType === ParseNodeType.TypeAnnotation &&
      (parent as TypeAnnotationNode).d.valueExpr === target
    ) {
      target = parent;
      parent = parent.parent;
    }
    return parent?.nodeType === ParseNodeType.Assignment &&
      (parent as AssignmentNode).d.leftExpr === target
      ? (parent as AssignmentNode).d.rightExpr
      : undefined;
  }

  // The declaration of what a name or attribute refers to, when there is one.
  private declaration(expression: ParseNode): Declaration | undefined {
    const name =
      expression.nodeType === ParseNodeType.Name
        ? (expression as NameNode)
        : expression.nodeType === ParseNodeType.MemberAccess
          ? (expression as MemberAccessNode).d.member
          : undefined;
    const found = name ? this.declarations(name) : [];
    return found.length === 1 ? found[0] : undefined;
  }
}
