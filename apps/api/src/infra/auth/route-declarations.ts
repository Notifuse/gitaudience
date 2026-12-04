import { Inject, Injectable, Module, type OnModuleInit, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { ROUTE_ACTION, type RouteDeclaration } from './route-action.js';

/** A REST route of the application and what it declares. */
export interface DeclaredRoute extends RouteDeclaration {
  method: string;
  /** The path as Nest mounts it, parameters included (`/api/members/:id`). */
  path: string;
}

/** Raised at start-up when a route has no declaration, or a non-GET/HEAD route declares `read` (fiche 10). */
export class RouteDeclarationError extends Error {
  constructor(problems: readonly string[]) {
    super(`Route declarations (fiche 10): ${problems.join('; ')}`);
    this.name = 'RouteDeclarationError';
  }
}

const READ_METHODS = new Set(['GET', 'HEAD']);

function joinPath(prefix: unknown, path: unknown): string {
  const parts = [prefix, path]
    .flatMap((part) => (Array.isArray(part) ? part : [part]))
    .filter((part): part is string => typeof part === 'string' && part !== '' && part !== '/');
  return `/${parts.map((part) => part.replace(/^\/+|\/+$/g, '')).join('/')}`;
}

function isDeclaration(value: unknown): value is RouteDeclaration {
  if (typeof value !== 'object' || value === null) return false;
  return 'action' in value && 'nature' in value && (value.nature === 'read' || value.nature === 'write');
}

/**
 * Checks, while the application starts, that every REST route declares its
 * action and nature (fiche 10, model §2.1: no exception); a problem stops
 * the start-up. Keeps the list of routes (the role guard test walks it,
 * T10.9).
 */
@Injectable()
export class RouteDeclarations implements OnModuleInit {
  private found: DeclaredRoute[] = [];

  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(MetadataScanner) private readonly scanner: MetadataScanner,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  get routes(): readonly DeclaredRoute[] {
    return this.found;
  }

  onModuleInit(): void {
    const problems: string[] = [];
    const routes: DeclaredRoute[] = [];
    for (const wrapper of this.discovery.getControllers()) {
      const { metatype, instance } = wrapper;
      if (typeof metatype !== 'function' || instance === null || typeof instance !== 'object') continue;
      const prefix: unknown = Reflect.getMetadata(PATH_METADATA, metatype);
      const prototype: object | null = Object.getPrototypeOf(instance);
      if (prototype === null) continue;
      for (const name of this.scanner.getAllMethodNames(prototype)) {
        const handler: unknown = Reflect.get(prototype, name);
        if (typeof handler !== 'function') continue;
        const methodValue: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        if (typeof methodValue !== 'number') continue; // not a route handler
        const method = RequestMethod[methodValue] ?? String(methodValue);
        const path = joinPath(prefix, Reflect.getMetadata(PATH_METADATA, handler));
        const declared: unknown = this.reflector.getAllAndOverride(ROUTE_ACTION, [handler, metatype]);
        if (!isDeclaration(declared)) {
          problems.push(`${method} ${path} declares no action and nature`);
          continue;
        }
        if (declared.nature === 'read' && !READ_METHODS.has(method)) {
          problems.push(`${method} ${path} is declared read: a ${method} route is always write`);
          continue;
        }
        routes.push({ method, path, action: declared.action, nature: declared.nature });
      }
    }
    if (problems.length > 0) throw new RouteDeclarationError(problems);
    this.found = routes;
  }
}

@Module({ imports: [DiscoveryModule], providers: [RouteDeclarations], exports: [RouteDeclarations] })
export class RouteDeclarationsModule {}
