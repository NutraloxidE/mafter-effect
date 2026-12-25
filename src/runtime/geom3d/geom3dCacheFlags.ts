// 3D text の prepared geometry cache（outline 抽出・輪郭正規化・押し出しの結果を持ち越す）。
// 既定 ON。runtime-only（project.json に保存しない・INV 非関与）。miss は必ず従来経路で作り直す。
//
//   globalThis.__mafterPreparedGeomCache = false   // 比較計測用に毎フレーム作り直す

export function isPreparedGeomCacheEnabled(): boolean {
  const g = globalThis as { __mafterPreparedGeomCache?: unknown };
  return g.__mafterPreparedGeomCache !== false;
}
