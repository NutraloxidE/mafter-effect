import { IndexedDbFs } from "../fs/IndexedDbFs";
import { SwitchableFs } from "../fs/SwitchableFs";

/** アプリ内保存（既定）。 */
export const internalFs = new IndexedDbFs("mafter-effect-fs");

/** エディタ共有の FS（§17 プロジェクトデータの正本）。store.getFs() と同一。 */
export const projectFs = new SwitchableFs(internalFs);
