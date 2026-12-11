import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/App";
import { ChainStatusProvider } from "./lib/status";
import { WalletProvider } from "./lib/wallet";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ChainStatusProvider>
      <WalletProvider>
        <App />
      </WalletProvider>
    </ChainStatusProvider>
  </StrictMode>,
);
