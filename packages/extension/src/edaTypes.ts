export interface EdaPinInfo {
  primitiveId: string;
  pinNumber: string;
  pinName: string;
  x: number;
  y: number;
}

export interface EdaComponentInfo {
  primitiveId: string;
  designator?: string;
  name?: string;
  x?: number;
  y?: number;
  rotation?: number;
}

export interface EdaDeviceSearchItem {
  uuid: string;
  libraryUuid: string;
  name: string;
  supplierId?: string;
  description?: string;
}

export interface EdaDocumentInfo {
  documentType?: number;
  uuid?: string;
  projectName?: string;
}

export interface EdaRuntime {
  sys_Environment?: {
    getEditorCurrentVersion?(): string | Promise<string>;
  };
  sys_Message?: {
    showToastMessage?(msg: string, type?: string): void;
  };
  sys_WebSocket?: {
    register?(
      id: string,
      url: string,
      onMessage: (ev: { data: string }) => void,
      onConnected?: () => void,
      // Extra callbacks: ignored by hosts that only support 4 args,
      // honoured by hosts that report close/error on the register tier.
      onClose?: (ev?: unknown) => void,
      onError?: (ev?: unknown) => void,
    ): void;
    create?(url: string): {
      onopen?: () => void;
      onmessage?: (ev: { data: unknown } | string) => void;
      onclose?: () => void;
      onerror?: (err: unknown) => void;
      send(data: string): void;
      close(): void;
    };
    send?(id: string, data: string): void;
    close?(id: string): void;
  };
  dmt_SelectControl?: {
    getCurrentDocumentInfo?(): Promise<EdaDocumentInfo | null>;
  };
  dmt_EditorControl?: {
    openDocument?(uuid: string): Promise<unknown>;
    saveDocument?(uuid?: string): Promise<boolean>;
    getCurrentDocumentInfo?(): Promise<EdaDocumentInfo | null>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  dmt_Project?: {
    getCurrentProjectInfo?(): Promise<{ uuid?: string; name?: string } | null>;
    save?(): Promise<boolean>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  dmt_Schematic?: {
    save?(): Promise<boolean>;
    getAllSchematicPagesInfo?(): Promise<unknown>;
    getCurrentSchematicPageInfo?(): Promise<unknown>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  dmt_Pcb?: {
    save?(): Promise<boolean>;
    getAllPcbsInfo?(): Promise<unknown>;
    getCurrentPcbInfo?(): Promise<unknown>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  lib_Device?: {
    search?(
      key: string,
      libraryUuid?: string,
      classification?: unknown,
      symbolType?: unknown,
      itemsOfPage?: number,
    ): Promise<EdaDeviceSearchItem[]>;
  };
  sch_PrimitiveComponent?: {
    getAll?(): Promise<EdaComponentInfo[]>;
    get?(id: string): Promise<unknown>;
    getAllPinsByPrimitiveId?(id: string): Promise<EdaPinInfo[]>;
    create?(
      device: { libraryUuid: string; uuid: string },
      x: number,
      y: number,
      subPartName?: string,
      rotation?: number,
    ): Promise<EdaComponentInfo | null>;
    modify?(
      id: string,
      prop: Record<string, unknown>,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveWire?: {
    getAll?(): Promise<unknown[]>;
    create?(line: number[], net?: string): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveNetFlag?: {
    getAll?(): Promise<unknown[]>;
    create?(
      identification: 'Power' | 'Ground',
      net: string,
      x: number,
      y: number,
      rotation?: number,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveNetPort?: {
    getAll?(): Promise<unknown[]>;
    create?(
      type: string,
      net: string,
      x: number,
      y: number,
      rotation?: number,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveText?: {
    getAll?(): Promise<unknown[]>;
    create?(
      x: number,
      y: number,
      content: string,
      rotation?: number,
    ): Promise<unknown>;
    modify?(id: string, prop: Record<string, unknown>): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveJunction?: {
    getAll?(): Promise<unknown[]>;
    create?(x: number, y: number): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveNoConnect?: {
    getAll?(): Promise<unknown[]>;
    create?(x: number, y: number): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveLine?: {
    getAll?(): Promise<unknown[]>;
    create?(line: number[]): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_PrimitiveRectangle?: {
    getAll?(): Promise<unknown[]>;
    create?(
      topLeftX: number,
      topLeftY: number,
      width: number,
      height: number,
      cornerRadius?: number,
      lineWidth?: number,
      lineType?: unknown,
      color?: string,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_Drc?: {
    check?(strict?: boolean, userInterface?: boolean): Promise<unknown>;
  };
  pcb_Drc?: {
    check?(strict?: boolean, userInterface?: boolean): Promise<unknown>;
    checkDetailed?(strict?: boolean): Promise<unknown>;
  };
  pcb_PrimitiveComponent?: {
    getAll?(): Promise<unknown[]>;
    get?(id: string): Promise<unknown>;
    getAllPadsByPrimitiveId?(id: string): Promise<unknown[]>;
    create?(
      device: { libraryUuid: string; uuid: string },
      layer: number,
      x: number,
      y: number,
      rotation?: number,
    ): Promise<unknown>;
    modify?(id: string, prop: Record<string, unknown>): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  pcb_PrimitivePad?: {
    getAll?(): Promise<unknown[]>;
    modify?(id: string, prop: Record<string, unknown>): Promise<unknown>;
  };
  pcb_PrimitiveLine?: {
    getAll?(): Promise<unknown[]>;
    create?(
      net: string,
      layer: number,
      startX: number,
      startY: number,
      endX: number,
      endY: number,
      width: number,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  pcb_PrimitiveArc?: {
    getAll?(): Promise<unknown[]>;
  };
  pcb_PrimitivePolyline?: {
    getAll?(): Promise<unknown[]>;
  };
  pcb_PrimitiveFill?: {
    getAll?(): Promise<unknown[]>;
  };
  pcb_PrimitiveVia?: {
    getAll?(): Promise<unknown[]>;
    create?(
      net: string,
      x: number,
      y: number,
      holeDiameter: number,
      diameter: number,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  pcb_PrimitiveString?: {
    getAll?(): Promise<unknown[]>;
    get?(id: string): Promise<unknown>;
    create?(
      layer: number,
      x: number,
      y: number,
      text: string,
      fontFamily?: string,
      fontSize?: number,
      lineWidth?: number,
      align?: unknown,
      rotation?: number,
      mirror?: boolean,
    ): Promise<unknown>;
    modify?(id: string, prop: Record<string, unknown>): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  pcb_PrimitivePour?: {
    getAll?(): Promise<unknown[]>;
    rebuildAllCopperRegions?(): Promise<unknown>;
    rebuildAll?(): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  pcb_PrimitiveRegion?: {
    getAll?(): Promise<unknown[]>;
    get?(id: string): Promise<unknown>;
    create?(
      net: string,
      layer: number,
      complexPolygon: unknown,
      ruleType?: unknown,
      regionName?: string,
    ): Promise<unknown>;
    delete?(ids: string | string[]): Promise<unknown>;
  };
  sch_Document?: {
    save?(): Promise<boolean>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  pcb_Document?: {
    save?(): Promise<boolean>;
    isModified?(): boolean | Promise<boolean>;
    hasUnsavedChanges?(): boolean | Promise<boolean>;
  };
  sch_ManufactureData?: {
    getBomFile?(): Promise<unknown>;
    getNetlistFile?(fileName?: string): Promise<unknown>;
    getExportDocumentFile?(fileName?: string, fileType?: string): Promise<unknown>;
    getPdfFile?(): Promise<unknown>;
  };
  pcb_ManufactureData?: {
    getGerberFile?(): Promise<unknown>;
    getPickAndPlaceFile?(): Promise<unknown>;
    getCoordinateFile?(): Promise<unknown>;
    getNetlistFile?(fileName?: string): Promise<unknown>;
    getPdfFile?(fileName?: string): Promise<unknown>;
  };
}
