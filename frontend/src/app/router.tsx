import { type AnchorHTMLAttributes, type MouseEvent, useEffect, useSyncExternalStore } from "react";

// Five routes do not need a routing library: History API + one listener.

const EVENT = "cadence:navigate";

function subscribe(callback: () => void) {
  window.addEventListener("popstate", callback);
  window.addEventListener(EVENT, callback);
  return () => {
    window.removeEventListener("popstate", callback);
    window.removeEventListener(EVENT, callback);
  };
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname, () => "/");
}

export function navigate(to: string) {
  if (to === window.location.pathname + window.location.search) return;
  window.history.pushState(null, "", to);
  window.dispatchEvent(new Event(EVENT));
  window.scrollTo(0, 0);
}

export type Route =
  | { name: "batch"; batchId: string; isDefault: boolean }
  | { name: "create" }
  | { name: "manage" }
  | { name: "audit" }
  | { name: "pricing" }
  | { name: "not-found" };

export function matchRoute(path: string, defaultBatchId: string): Route {
  const clean = path.replace(/\/+$/, "") || "/";
  if (clean === "/") return { name: "batch", batchId: defaultBatchId, isDefault: true };
  const batch = /^\/batch\/([^/]+)$/.exec(clean);
  if (batch) return { name: "batch", batchId: decodeURIComponent(batch[1]!).toLowerCase(), isDefault: false };
  if (clean === "/create") return { name: "create" };
  if (clean === "/manage") return { name: "manage" };
  if (clean === "/audit") return { name: "audit" };
  if (clean === "/pricing") return { name: "pricing" };
  return { name: "not-found" };
}

/** An in-app link: plain clicks navigate without a reload, modified clicks behave as usual. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={handle} {...rest} />;
}

/** Sets the document title for the current view. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Cadence`;
  }, [title]);
}
