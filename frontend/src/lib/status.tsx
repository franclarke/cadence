import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

import { fetchProxyStatus, type ProxyStatus } from "./chain";

// Whether this server can reach Preprod (a provider key is configured). Read
// once at start; pages fall back to the recorded, unverified demo without it.

type ChainStatus = { state: "checking" } | ({ state: "ready" } & ProxyStatus);

const Ctx = createContext<ChainStatus>({ state: "checking" });

export function ChainStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ChainStatus>({ state: "checking" });
  useEffect(() => {
    let live = true;
    fetchProxyStatus().then((s) => live && setStatus({ state: "ready", ...s }));
    return () => {
      live = false;
    };
  }, []);
  return <Ctx.Provider value={status}>{children}</Ctx.Provider>;
}

export const useChainStatus = () => useContext(Ctx);
