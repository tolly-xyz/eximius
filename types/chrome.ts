type SessionStorage = Partial<{
  windowId: number;
  balls: string[];
}>;

declare namespace chrome.storage {
  export interface StorageArea {
    get(
      keys?:
        | keyof SessionStorage
        | Array<keyof SessionStorage>
        | Partial<SessionStorage>
        | null,
    ): Promise<Partial<SessionStorage>>;
  }
}
