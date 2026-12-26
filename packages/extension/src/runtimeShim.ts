import type { EdaRuntime } from './edaTypes.js';

function pickObj<T = Record<string, unknown>>(
  roots: unknown[],
  ...names: string[]
): T | undefined {
  for (const root of roots) {
    if (!root || typeof root !== 'object') continue;
    const rec = root as Record<string, unknown>;
    for (const name of names) {
      const val = rec[name];
      if (val && (typeof val === 'object' || typeof val === 'function')) {
        return val as T;
      }
    }
  }
  return undefined;
}

function mapToastType(type?: string): string {
  const enumObj = (globalThis as Record<string, unknown>).ESYS_ToastMessageType as
    | Record<string, string>
    | undefined;
  if (enumObj) {
    if (type === 'success' && typeof enumObj.SUCCESS === 'string') return enumObj.SUCCESS;
    if (type === 'warn' && typeof enumObj.WARNING === 'string') return enumObj.WARNING;
    if (type === 'error' && typeof enumObj.ERROR === 'string') return enumObj.ERROR;
    if (typeof enumObj.INFO === 'string') return enumObj.INFO;
  }
  return type ?? 'info';
}

function pickMerged<T extends Record<string, unknown>>(
  roots: unknown[],
  ...names: string[]
): T | undefined {
  const merged: Record<string, unknown> = {};
  let found = false;
  for (const name of names) {
    for (const root of roots) {
      if (!root || typeof root !== 'object') continue;
      const val = (root as Record<string, unknown>)[name];
      if (val && (typeof val === 'object' || typeof val === 'function')) {
        found = true;
        const src = val as Record<string, unknown>;
        for (const key of Object.keys(src)) {
          if (merged[key] === undefined && src[key] !== undefined) {
            merged[key] = typeof src[key] === 'function' ? (src[key] as Function).bind(val) : src[key];
          }
        }
        // Copy static prototype/class methods when val is a class/function
        if (typeof val === 'function') {
          for (const key of Object.getOwnPropertyNames(val)) {
            if (key === 'length' || key === 'name' || key === 'prototype') continue;
            if (merged[key] === undefined && typeof src[key] === 'function') {
              merged[key] = (src[key] as Function).bind(val);
            }
          }
        } else {
          // Copy prototype methods on class instances (e.g. eda.sch_Document.save on 4.1.140)
          let proto = Object.getPrototypeOf(val);
          while (proto && proto !== Object.prototype) {
            for (const key of Object.getOwnPropertyNames(proto)) {
              if (key === 'constructor') continue;
              if (merged[key] === undefined && typeof src[key] === 'function') {
                merged[key] = (src[key] as Function).bind(val);
              }
            }
            proto = Object.getPrototypeOf(proto);
          }
        }
      }
    }
  }
  return found ? (merged as T) : undefined;
}

/**
 * Resolve EasyEDA Pro runtime APIs across both `eda.<camelCase>` and
 * EasyEDA Pro 4.1.128 uppercase globals (`SYS_WebSocket`, `SCH_PrimitiveComponent`, etc.).
 */
export function resolveEdaRuntime(explicitEda?: EdaRuntime): EdaRuntime {
  const g = globalThis as Record<string, unknown>;
  const roots: unknown[] = [explicitEda, g.eda, g];

  const sysMessageObj = pickObj<NonNullable<EdaRuntime['sys_Message']>>(
    roots,
    'sys_Message',
    'SYS_Message',
  );
  const toastObj = pickObj<{ showMessage?(msg: string, type?: string): void }>(
    roots,
    'sys_ToastMessage',
    'SYS_ToastMessage',
  );

  const sysMessage: EdaRuntime['sys_Message'] =
    sysMessageObj?.showToastMessage
      ? sysMessageObj
      : toastObj?.showMessage
        ? {
            showToastMessage: (msg: string, type?: string) =>
              toastObj.showMessage!(msg, mapToastType(type)),
          }
        : undefined;

  const schDoc = pickMerged<NonNullable<EdaRuntime['dmt_Schematic']>>(
    roots,
    'dmt_Schematic',
    'DMT_Schematic',
    'sch_Document',
    'SCH_Document',
  );
  const pcbDoc = pickMerged<NonNullable<EdaRuntime['dmt_Pcb']>>(
    roots,
    'dmt_Pcb',
    'DMT_Pcb',
    'pcb_Document',
    'PCB_Document',
  );

  const schComp = pickObj<
    NonNullable<EdaRuntime['sch_PrimitiveComponent']> & {
      createNetFlag?: NonNullable<EdaRuntime['sch_PrimitiveNetFlag']>['create'];
      createNetPort?: NonNullable<EdaRuntime['sch_PrimitiveNetPort']>['create'];
    }
  >(roots, 'sch_PrimitiveComponent', 'SCH_PrimitiveComponent');

  const dmtProject = pickObj<NonNullable<EdaRuntime['dmt_Project']>>(
    roots,
    'dmt_Project',
    'DMT_Project',
  );

  const netFlagObj = pickObj<NonNullable<EdaRuntime['sch_PrimitiveNetFlag']>>(
    roots,
    'sch_PrimitiveNetFlag',
    'SCH_PrimitiveNetFlag',
  );
  const netPortObj = pickObj<NonNullable<EdaRuntime['sch_PrimitiveNetPort']>>(
    roots,
    'sch_PrimitiveNetPort',
    'SCH_PrimitiveNetPort',
  );

  return {
    sys_Environment: pickObj(roots, 'sys_Environment', 'SYS_Environment'),
    sys_Message: sysMessage,
    sys_WebSocket: pickObj(roots, 'sys_WebSocket', 'SYS_WebSocket'),
    dmt_SelectControl: pickObj(roots, 'dmt_SelectControl', 'DMT_SelectControl'),
    dmt_EditorControl: pickObj(roots, 'dmt_EditorControl', 'DMT_EditorControl'),
    dmt_Project: dmtProject,
    dmt_Schematic: schDoc,
    dmt_Pcb: pcbDoc,
    sch_Document: pickObj(roots, 'sch_Document', 'SCH_Document'),
    pcb_Document: pickObj(roots, 'pcb_Document', 'PCB_Document'),
    lib_Device: pickObj(roots, 'lib_Device', 'LIB_Device'),
    sch_PrimitiveComponent: schComp,
    sch_PrimitiveWire: pickObj(roots, 'sch_PrimitiveWire', 'SCH_PrimitiveWire'),
    sch_PrimitiveNetFlag: schComp?.createNetFlag
      ? {
          ...(netFlagObj ?? {}),
          create: (...args) => schComp.createNetFlag!(...args),
          delete: netFlagObj?.delete
            ? netFlagObj.delete.bind(netFlagObj)
            : schComp.delete?.bind(schComp),
        }
      : netFlagObj,
    sch_PrimitiveNetPort: schComp?.createNetPort
      ? {
          ...(netPortObj ?? {}),
          create: (...args) => schComp.createNetPort!(...args),
          delete: netPortObj?.delete
            ? netPortObj.delete.bind(netPortObj)
            : schComp.delete?.bind(schComp),
        }
      : netPortObj,
    sch_PrimitiveText: pickObj(roots, 'sch_PrimitiveText', 'SCH_PrimitiveText'),
    sch_PrimitiveJunction: pickObj(roots, 'sch_PrimitiveJunction', 'SCH_PrimitiveJunction'),
    sch_PrimitiveNoConnect: pickObj(roots, 'sch_PrimitiveNoConnect', 'SCH_PrimitiveNoConnect'),
    sch_PrimitiveLine: pickObj(roots, 'sch_PrimitiveLine', 'SCH_PrimitiveLine'),
    sch_PrimitiveRectangle: pickObj(roots, 'sch_PrimitiveRectangle', 'SCH_PrimitiveRectangle'),
    sch_Drc: pickObj(roots, 'sch_Drc', 'SCH_Drc'),
    pcb_Drc: pickObj(roots, 'pcb_Drc', 'PCB_Drc'),
    pcb_PrimitiveComponent: pickObj(roots, 'pcb_PrimitiveComponent', 'PCB_PrimitiveComponent'),
    pcb_PrimitivePad: pickObj(roots, 'pcb_PrimitivePad', 'PCB_PrimitivePad'),
    pcb_PrimitiveLine: pickObj(roots, 'pcb_PrimitiveLine', 'PCB_PrimitiveLine'),
    pcb_PrimitiveArc: pickObj(roots, 'pcb_PrimitiveArc', 'PCB_PrimitiveArc'),
    pcb_PrimitivePolyline: pickObj(roots, 'pcb_PrimitivePolyline', 'PCB_PrimitivePolyline'),
    pcb_PrimitiveFill: pickObj(roots, 'pcb_PrimitiveFill', 'PCB_PrimitiveFill'),
    pcb_PrimitiveVia: pickObj(roots, 'pcb_PrimitiveVia', 'PCB_PrimitiveVia'),
    pcb_PrimitiveString: pickObj(roots, 'pcb_PrimitiveString', 'PCB_PrimitiveString'),
    pcb_PrimitivePour: pickObj(roots, 'pcb_PrimitivePour', 'PCB_PrimitivePour'),
    pcb_PrimitiveRegion: pickObj(roots, 'pcb_PrimitiveRegion', 'PCB_PrimitiveRegion'),
    sch_ManufactureData: pickObj(
      roots,
      'sch_ManufactureData',
      'SCH_ManufactureData',
    ),
    pcb_ManufactureData: pickObj(
      roots,
      'pcb_ManufactureData',
      'PCB_ManufactureData',
    ),
  };
}
