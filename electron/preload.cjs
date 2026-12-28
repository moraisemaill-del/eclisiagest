'use strict';
/**
 * Ponte mínima entre a interface (sandbox) e o processo principal.
 * Só estas três funções ficam visíveis em window.ecclesiaDesktop;
 * nada de ipcRenderer, shell ou Node exposto.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ecclesiaDesktop', {
  /** Apaga sessão, cookies e cache do disco (chamado no logout). */
  clearSession: () => ipcRenderer.invoke('session:clear'),
  /** Versão do programa instalado. */
  getInfo: () => ipcRenderer.invoke('app:info'),
  /** Abre um comprovante (data URL de imagem/PDF) no visualizador do Windows. */
  openDataUrl: (dataUrl) => ipcRenderer.invoke('file:open-data-url', String(dataUrl)),
});
