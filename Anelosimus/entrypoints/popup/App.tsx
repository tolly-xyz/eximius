import { createSignal, onCleanup, Show } from "solid-js";
import type { Status } from "../background";

export default function App() {
  const [status, setStatus] = createSignal<Status>({});
  const refresh = (retry = false) =>
    chrome.runtime.sendMessage({ op: "status", retry }).then(setStatus);
  refresh();
  const timer = setInterval(refresh, 1000);
  onCleanup(() => clearInterval(timer));

  return (
    <Show
      when={status().port}
      fallback={
        <>
          <p>Not connected</p>
          <p class="detail">{status().error}</p>
          <button onClick={() => refresh(true)}>Retry</button>
        </>
      }
    >
      <p>Listening on 127.0.0.1:{status().port}</p>
    </Show>
  );
}
