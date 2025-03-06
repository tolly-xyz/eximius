interface NativePort extends chrome.runtime.Port {
  onMessage: chrome.events.Event<
    (message: InboundMessage, port: NativePort) => void
  >;

  postMessage: (message: OutboundMessage) => void;
}

declare namespace chrome.runtime {
  export function connectNative(application: string): NativePort;
}
