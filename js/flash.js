// Flashing backends: esptool.js for ESP32, adafruit-nrfutil style serial DFU for nRF52
import { Dfu } from '/lib/dfu.js';
import { ESPLoader, Transport, HardReset } from '/lib/esp32.js';
import { blobToBinaryString, delay } from './util.js';

// ESP32 app partition; merged images (bootloader + partitions + app) start at 0
const ESP32_APP_ADDRESS = 0x10000;

export async function downloadFirmware(url) {
  console.log(`downloading: ${url}`);
  const res = await fetch(url);
  if(!res.ok) {
    throw new Error(`Could not download the firmware file from the server, reported: HTTP ${res.status}.\nPlease try again.`);
  }

  return await res.blob();
}

export const isMergedImage = (filename) => /-merged\.bin$/.test(filename);

export function esp32Address(file) {
  return file.type === 'flash-wipe' || isMergedImage(file.title ?? file.file?.name ?? '') ? 0 : ESP32_APP_ADDRESS;
}

// Picks the file to flash from a version's files (custom uploads carry the File object itself)
export function pickFlashFile(files, { esp32, wipe }) {
  const flashFiles = files.filter(f => f.type.startsWith('flash'));
  if(esp32) {
    const preferred = flashFiles.find(f => f.type === (wipe ? 'flash-wipe' : 'flash-update'));
    if(preferred) return preferred;
    return flashFiles.find(f => f.type === 'flash' && (!wipe || f.file));
  }

  return flashFiles[0];
}

async function pulseRts(transport) {
  await transport.setRTS(true);
  await delay(100);
  await transport.setRTS(false);
}

// onLoader receives the ESPLoader as soon as it exists, so the caller can release the port later
export async function flashEsp32(port, data, { address, eraseAll, terminal, onProgress, onLoader, expectedChip, requiredFlash }) {
  const images = Array.isArray(data) ? data : [{data,address}];
  if (!images.length) throw new Error('Empty flash plan');
  const sorted = [...images].sort((a,b)=>a.address-b.address);
  for(let i=0;i<sorted.length;i++){
    const image=sorted[i];
    if(!Number.isSafeInteger(image.address) || image.address<0 || !image.data?.size ||
      (i>0 && sorted[i-1].address+sorted[i-1].data.size>image.address)) throw new Error('Invalid or overlapping flash plan');
  }
  const totalSize=images.reduce((sum,image)=>sum+image.data.size,0);
  const transport = new Transport(port, true);
  const options = {
    transport, terminal, compress: true, eraseAll, flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
    baudrate: 115200, romBaudrate: 115200, enableTracing: false,
    fileArray: await Promise.all(images.map(async image=>({data:await blobToBinaryString(image.data),address:image.address}))),
    reportProgress: (index,written,total) => {
      const previous=images.slice(0,index).reduce((sum,image)=>sum+image.data.size,0);
      onProgress(Math.min(99,100*(previous+images[index].data.size*written/total)/totalSize));
    },
  };
  const loader = new ESPLoader(options);
  loader.hr = new HardReset(transport);
  onLoader?.(loader);
  try {
    await loader.main();
    await loader.flashId();
    if(expectedChip) {
      const normalize = value=>String(value??'').toLowerCase().replace(/[-_]/g,'');
      if(normalize(loader.chip?.CHIP_NAME)!==normalize(expectedChip)) throw new Error('Connected ESP chip does not match the selected firmware');
      const size=(await loader.getFlashSize())*1024;
      if(!Number.isFinite(size) || size<requiredFlash || images.some(image=>image.address+image.data.size>size))
        throw new Error('Connected device flash is too small or could not be detected');
    }
    await loader.writeFlash(options);
    await delay(100);
    await loader.after('hard_reset');
    await delay(100);
  } catch(e) {
    console.error(e);
    throw new Error('ESP32 flashing failed: '+e.message);
  } finally {
    try { await pulseRts(transport); }
    finally { await transport.disconnect(); }
  }
}

export async function flashNrf52(dfu, data, onProgress) {
  try {
    await dfu.dfuUpdate(data, onProgress);
  }
  catch(e) {
    console.error(e);
    throw new Error(`nRF flashing failed: ${e}. Please reset the device and try again.`);
  }
}

// Resets / closes whatever a previous flashing attempt left open
export async function releaseFlasher(instance) {
  try {
    if(instance instanceof ESPLoader) {
      await instance.hr.reset();
      await instance.transport.disconnect();
    }
    else if(instance instanceof Dfu) {
      await instance.port.close();
    }
  }
  catch(e) {
    console.error(e);
  }
}

export { Dfu };
