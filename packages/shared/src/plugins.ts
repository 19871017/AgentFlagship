export interface PluginInfo {
  id:string;
  label:string;
  kind:'mcp'|'skill';
  permission:string;
  revision:string;
  enabled:boolean;
  blocked?:string;
  source:'builtin'|'global'|'workspace';
  calls:number;
  denied:number;
  failures:number;
  elapsedMs:number;
  outputBytes:number;
}
export interface PluginReceipt {
  id:string;
  pluginId:string;
  sessionId:string;
  at:number;
  status:'ok'|'denied'|'failed';
  elapsedMs:number;
  outputBytes:number;
}
export interface PluginCatalog { workspace:string; items:PluginInfo[]; receipts:PluginReceipt[] }
export interface PluginChange { id:string; enabled:boolean; revision:string; confirmed?:boolean }
