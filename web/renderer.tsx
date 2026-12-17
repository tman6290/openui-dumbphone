// OpenUI's own React renderer, bundled for the simulator's comparison pane.
import { createRoot } from "react-dom/client";
import { Renderer } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import "@openuidev/react-ui/styles/index.css";

(window as any).mountOpenUI = (el: HTMLElement) => {
  const root = createRoot(el);
  return (response: string, isStreaming: boolean) =>
    root.render(<Renderer response={response || null} library={openuiLibrary} isStreaming={isStreaming} />);
};
