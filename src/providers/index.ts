import type { Provider } from "../types";
import { circleci } from "./circleci";
import { github } from "./github";
import { gitlab } from "./gitlab";
import { linear } from "./linear";
import { netlify } from "./netlify";
import { railway } from "./railway";
import { sentry } from "./sentry";
import { vercel } from "./vercel";

export const PROVIDERS: ReadonlyMap<string, Provider> = new Map(
  [github, gitlab, vercel, netlify, railway, circleci, sentry, linear].map((provider) => [provider.id, provider]),
);

/** The provider for a path segment. A Map, so `constructor` and `__proto__` are just unknown names. */
export function getProvider(id: string): Provider | undefined {
  return PROVIDERS.get(id);
}
