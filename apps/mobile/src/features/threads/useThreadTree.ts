import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { threadFamilies } from "../../state/threads";

/**
 * Keeps missing thread-family shell rows mounted while expanded or filtered parents reference them.
 */
export function useThreadTreeFamilies(families: ReadonlyArray<ScopedThreadRef>) {
  const mountedRef = useRef<Map<string, () => void>>(new Map());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe/unsubscribe threadFamilies mounts as expanded or filtered parents change
  useEffect(() => {
    const mounted = mountedRef.current;
    const desired = new Map<string, ScopedThreadRef>();
    for (const ref of families) {
      desired.set(scopedThreadKey(ref), ref);
    }
    for (const [key, release] of mounted) {
      if (!desired.has(key)) {
        release();
        mounted.delete(key);
      }
    }
    for (const [key, ref] of desired) {
      if (!mounted.has(key)) {
        mounted.set(key, threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId));
      }
    }
  }, [families]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release any retained family mounts on unmount
  useEffect(() => {
    const mounted = mountedRef.current;
    return () => {
      for (const release of mounted.values()) {
        release();
      }
      mounted.clear();
    };
  }, []);
}

/**
 * Expands the listed ancestor chain once when the user opens a child chat, without re-opening
 * ancestors the user later collapses while staying on that chat.
 */
export function useRevealThreadTreeRoute(
  routePath: ReadonlyArray<string>,
  expandParents: ((keys: ReadonlyArray<string>) => void) | undefined,
) {
  const revealedRef = useRef("");
  const routeKey = routePath.length > 1 ? routePath.join("\n") : "";
  const expandRef = useRef(expandParents);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep latest expand callback without re-triggering reveal on unrelated renders
  useEffect(() => {
    expandRef.current = expandParents;
  }, [expandParents]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal a newly opened child chat by expanding its ancestor rows once
  useEffect(() => {
    if (routeKey === "") {
      revealedRef.current = "";
      return;
    }
    if (revealedRef.current === routeKey) return;
    const expand = expandRef.current;
    if (expand === undefined) return;
    revealedRef.current = routeKey;
    expand(routePath.slice(0, -1));
  }, [routeKey, routePath]);
}
