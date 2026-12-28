/** API mínima exposta pelo electron/preload.cjs (só existe no programa desktop). */
interface EcclesiaDesktopApi {
  clearSession: () => Promise<boolean>;
  getInfo: () => Promise<{ version: string; platform: string } | null>;
  openDataUrl: (dataUrl: string) => Promise<boolean>;
}

interface Window {
  ecclesiaDesktop?: EcclesiaDesktopApi;
}
