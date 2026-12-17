// OpenUI's own React renderer, bundled for the simulator's comparison pane.
import { createRoot } from "react-dom/client";
import { Renderer } from "@openuidev/react-lang";
import { ThemeProvider } from "@openuidev/react-ui";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import "@openuidev/react-ui/styles/index.css";

(window as any).mountOpenUI = (el: HTMLElement) => {
  const root = createRoot(el);
  // `state` carries what the caller typed on the keypad, so the browser form fills in step.
  return (response: string, isStreaming: boolean, state?: Record<string, any>) =>
    root.render(
      // The pane has a light background, so the theme is pinned to light whatever the OS prefers.
      <ThemeProvider mode="light">
        {/* Remount when the stream ends so tabs settle on their first item, as a fresh page load would. */}
        <Renderer key={isStreaming ? "streaming" : "done"} response={response || null} library={openuiLibrary} isStreaming={isStreaming} initialState={state} />
      </ThemeProvider>,
    );
};
