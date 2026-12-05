// One aggregated observation per logical operation, never a D1 write.
type MeterEnv = { DB: D1Database; USAGE_METRICS?: AnalyticsEngineDataset };
type Counts = { read: number; written: number; known: number; unknown: number };
export function usageScope<T extends MeterEnv>(source:T, name:string, requests=0) {
  const sink=source.USAGE_METRICS;
  if(!sink) return {env:source,finish:()=>{}};
  const counts:Counts={read:0,written:0,known:0,unknown:0};
  const statements=new WeakMap<object,D1PreparedStatement>();
  let finished=false;
  function collect(result:unknown) {
    const m=(result as {meta?:{rows_read?:number;rows_written?:number}} | null)?.meta;
    if(m && typeof m.rows_read==="number" && typeof m.rows_written==="number" &&
       Number.isFinite(m.rows_read) && Number.isFinite(m.rows_written)) {
      counts.read+=Math.max(0,m.rows_read); counts.written+=Math.max(0,m.rows_written); counts.known++;
    } else counts.unknown++;
  }
  function wrap(stmt:D1PreparedStatement):D1PreparedStatement {
    const proxy=new Proxy(stmt,{
      get(target,key) {
        if(key==="bind")return (...args:unknown[])=>wrap(target.bind(...args));
        if(key==="all"||key==="run")return async (...args:unknown[])=>{
          try{const result=await Reflect.apply(target[key],target,args);collect(result);return result;}
          catch(e){counts.unknown++;throw e;}
        };
        // D1 first() does not change SQL or append LIMIT; all() executes the
        // same statement once, exposing the metadata first() discards.
        if(key==="first")return async (column?:string)=>{
          let result:D1Result<Record<string,unknown>>;
          try{result=await target.all<Record<string,unknown>>();collect(result);}
          catch(e){counts.unknown++;throw e;}
          const row=result.results?.[0];
          if(row===undefined)return null;
          if(column===undefined)return row;
          if(!Object.prototype.hasOwnProperty.call(row,column))throw new Error("D1_ERROR: Column not found");
          return row[column];
        };
        if(key==="raw")return async (...args:unknown[])=>{
          counts.unknown++;return Reflect.apply(target.raw,target,args);
        };
        const value=Reflect.get(target,key,target);
        return typeof value==="function"?value.bind(target):value;
      }
    });
    statements.set(proxy,stmt);
    return proxy;
  }
  const db=new Proxy(source.DB,{
    get(target,key) {
      if(key==="prepare")return (sql:string)=>wrap(target.prepare(sql));
      if(key==="batch")return async (items:D1PreparedStatement[])=>{
        try{const result=await target.batch(items.map(v=>statements.get(v)??v));result.forEach(collect);return result;}
        catch(e){counts.unknown+=items.length;throw e;}
      };
      const value=Reflect.get(target,key,target);
      return typeof value==="function"?value.bind(target):value;
    }
  });
  const env=new Proxy(source,{get(target,key){return key==="DB"?db:Reflect.get(target,key,target);}});
  return {env,finish(){
    if(finished)return;finished=true;
    try{sink.writeDataPoint({indexes:[name],blobs:[name],doubles:[counts.read,counts.written,requests,counts.known,counts.unknown,1]});}
    catch{/* Monitoring must never affect application work. */}
  }};
}
export async function measureUsage<T extends MeterEnv,R>(env:T,name:string,requests:number,work:(scoped:T)=>Promise<R>):Promise<R>{
  const scope=usageScope(env,name,requests);
  try{return await work(scope.env);}finally{scope.finish();}
}
export function usageRoute(path:string):string {
  if(path==="/health")return "CLOUD HEALTH";
  if(path==="/eventsub")return "CHAT & EVENTSUB";
  if(path==="/api/status"||path==="/api/dashboard")return "CLOUD STATUS";
  if(path.startsWith("/api/pokemon"))return "POKEMON API";
  if(path.startsWith("/api/raffle"))return "RAFFLE API";
  if(path.startsWith("/api/admin/discord")||path.startsWith("/api/discord")||path.startsWith("/discord/")||path.startsWith("/api/admin/fc-linkshell"))return "DISCORD API";
  if(path.startsWith("/api/admin/ffxiv"))return "FFXIV API";
  if(path.startsWith("/api/oauth")||path.startsWith("/api/admin/oauth"))return "CLOUD AUTH";
  if(path.startsWith("/api/points")||path.startsWith("/api/exp"))return "POINTS & EXP SETTINGS";
  if(/^\/api\/(accounts|ranking|leaderboard|levels|public-stats|public-rewards|avatars)/.test(path))return "PROGRESSION & WEBSITE";
  if(path.startsWith("/api/command"))return "COMMAND SETTINGS";
  return "OTHER CLOUD REQUESTS";
}
