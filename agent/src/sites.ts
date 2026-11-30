import {cmsInput,cmsRelease,type CmsInstall} from './cms-release.js';
import {soundwerksInput,soundwerksRelease,type SoundwerksInstall} from './soundwerks-release.js';
import {runSoundwerksWorker,runSoundwerksUpdateWorker,type SoundwerksUpdateMode} from './soundwerks.js';
import {soundwerksUpdateInput,verifySoundwerksTarget,type SoundwerksUpdateInput} from './soundwerks-updates.js';
import {runCmsWorker} from './cms.js';
import {wordpressInput,wordpressRelease,type WordPressInstall} from './wordpress-release.js';
import {runWordPressWorker} from './wordpress.js';
import { starter, starterSource } from './app-starters.js';
import { constants } from 'node:fs';
import { open, mkdir, lstat, rename, chown, rmdir, readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID, createHash, X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDomain, relativeParts, MAX_FILE_BYTES } from './site-files.js';
import { defaultWafPolicy, validateWaf, isValidWaf, nginxWafZone, nginxWafLocation, type WafPolicy } from './waf.js';
import {nodeSitePort,phpPoolPath,phpPoolConfig,nodeUnitPath,nodeUnitName,nodeUnitConfig,pythonUnitConfig,runtimeContainerName,dockerRunArgs,runtimeNginxLocation} from './site-runtimes.js';

const exec = promisify(execFile);
export type Application={id:string;appId:'wordpress'|'devone-cms-v2'|'creative-soundwerks';version:string;databaseId?:string;sourceRevision?:string;stage:'database'|'installing'|'publishing'|'verifying'|'complete'};
export type Site = { application?:Application; id: string; domain: string; user: string; uid?: number; gid?: number; siteType?: 'static' | 'files' | 'php' | 'node' | 'python' | 'container'; runtimeVersion?:'8.3'|'22'|'3.12'; appActive?:boolean; waf?:WafPolicy; webServer: 'nginx' | 'none'; state: 'provisioning' | 'ready' | 'disabled' | 'updating' | 'needs_inspection'; createdAt: string; aliases?: string[]; revision?: number; configHash?: string; tls?: boolean; certificateIssued?: boolean };
type Options = { registry: string; base: string; nginx: string; panelDomain: string; requireRoot?: boolean; certificates?: string; phpPoolDir?:string; nodeUnitDir?:string; ownership?: typeof chown; worker?: (site: Site,request: Record<string,unknown>) => Promise<unknown>; command?: (command: string, args: string[]) => Promise<string>; cmsWorker?:typeof runCmsWorker;cmsHealth?:(site:Site)=>Promise<void>;wordpressWorker?:typeof runWordPressWorker; wordpressHealth?:(site:Site)=>Promise<void>;soundwerksUpdateWorker?:(site:Site,stage:string,data:string,backup:string,target:string,mode:SoundwerksUpdateMode)=>Promise<void>;soundwerksUpdateHealth?:(site:Site)=>Promise<void>;soundwerksWorker?:typeof runSoundwerksWorker;soundwerksHealth?:(site:Site)=>Promise<void>;soundwerksBootstrap?:(site:Site,input:SoundwerksInstall,token:string)=>Promise<void> };
export function siteInput(input: unknown): { domain: string; webServer: 'nginx' | 'none'; siteType: 'static' | 'files' | 'php' | 'node' | 'python' | 'container'; runtimeVersion?:'8.3'|'22'|'3.12' } {
  if (!input || typeof input !== 'object') throw new Error('invalid_site');
  const body = input as Record<string,unknown>;
  const domain = validateDomain(body.domain);
  if (body.webServer !== 'nginx' && body.webServer !== 'none') throw new Error('invalid_web_server');
  const siteType = body.siteType === undefined ? (body.webServer === 'nginx' ? 'static' : 'files') : body.siteType;
  if(!['static','files','php','node','python','container'].includes(siteType as string)||
    (siteType==='files'?body.webServer!=='none':body.webServer!=='nginx'))throw Error('unsupported_site_type');
  const version=body.runtimeVersion;
  if(siteType==='php'&&version!=='8.3'||siteType==='node'&&version!=='22'||siteType==='python'&&version!=='3.12'||siteType==='container'&&version!==undefined&&version!==''&&version!==null||
    ['static','files'].includes(siteType as string)&&version!==undefined&&version!==''&&version!==null)throw Error('unsupported_runtime_version');
  return { domain, webServer: body.webServer, siteType:siteType as 'static'|'files'|'php'|'node'|'python'|'container',
    ...((siteType==='php'||siteType==='node'||siteType==='python')?{runtimeVersion:version as '8.3'|'22'|'3.12'}:{}) };
}
export function validRecord(site: Site) {
  return (site.application===undefined||( /^app_[a-f0-9]{16}$/.test(site.application.id)&&['wordpress','devone-cms-v2','creative-soundwerks'].includes(site.application.appId)&&/^\d+\.\d+\.\d+(?:-[a-z0-9.]+)?$/.test(site.application.version)&&(['wordpress','creative-soundwerks'].includes(site.application.appId)?/^db_[a-f0-9]{16}$/.test(site.application.databaseId??''):site.application.databaseId===undefined)&&(site.application.sourceRevision===undefined||/^[a-f0-9]{40}$/.test(site.application.sourceRevision))&&['database','installing','publishing','verifying','complete'].includes(site.application.stage))) && /^site_[a-f0-9]{16}$/.test(site.id) && site.user === `dvs_${site.id.slice(5)}` && validateDomain(site.domain) === site.domain && ['nginx','none'].includes(site.webServer) && (site.siteType === undefined || (site.siteType === 'static' && site.webServer === 'nginx') || (site.siteType === 'files' && site.webServer === 'none') || (['php','node','python','container'].includes(site.siteType) && site.webServer === 'nginx')) && (site.siteType === 'php' ? site.runtimeVersion === '8.3' : site.siteType === 'node' ? site.runtimeVersion === '22' : site.siteType === 'python' ? site.runtimeVersion === '3.12' : site.runtimeVersion === undefined) && ['provisioning','ready','disabled','updating','needs_inspection'].includes(site.state) && (site.aliases === undefined || Array.isArray(site.aliases) && site.aliases.length <= 20 && site.aliases.every(alias => validateDomain(alias) === alias)) && (site.revision === undefined || Number.isSafeInteger(site.revision) && site.revision >= 1) && (site.tls === undefined || typeof site.tls === 'boolean') && (site.certificateIssued === undefined || typeof site.certificateIssued === 'boolean') && (site.configHash === undefined || /^[a-f0-9]{64}$/.test(site.configHash)) && (site.waf === undefined || isValidWaf(site.waf)) && (site.appActive === undefined || typeof site.appActive === 'boolean') && (site.uid === undefined || Number.isInteger(site.uid) && site.uid >= 1000) && (site.gid === undefined || Number.isInteger(site.gid) && site.gid >= 1000);
}
export class SiteManager {
  private runningSite: string | null = null;
  private fileActive = 0;
  private filePending = 0;
  private fileQueues = new Map<string,Promise<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly command: (command: string, args: string[]) => Promise<string>;
  constructor(private options: Options) {
    this.command = options.command ?? (async (command,args) => (await exec(command,args,{timeout:command === 'certbot' ? 180000 : command === 'docker' ? 300000 : 30000,maxBuffer:command === 'nginx' && args[0] === '-T' ? 1048576 : command==='docker'?1048576:65536})).stdout);
  }
  private async registry(): Promise<Site[]> {
    if (this.options.requireRoot !== false && process.getuid?.() !== 0) throw new Error('root_agent_required');
    await mkdir(this.options.registry, { mode: 0o700, recursive: true });
    const directory = await lstat(this.options.registry);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) || (this.options.requireRoot !== false && directory.uid !== 0)) throw new Error('unsafe_registry');
    let handle;
    try { handle = await open(join(this.options.registry,'sites.json'), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576 || (stat.mode & 0o077) || (this.options.requireRoot !== false && stat.uid !== 0)) throw new Error('unsafe_registry');
      const sites = JSON.parse(await handle.readFile('utf8')) as Site[];
      if (!Array.isArray(sites) || sites.length > 100 || sites.some(site => !validRecord(site)) || new Set(sites.map(site => site.id)).size !== sites.length || new Set(sites.flatMap(site=>[site.domain,...(site.aliases ?? [])])).size !== sites.flatMap(site=>[site.domain,...(site.aliases ?? [])]).length) throw new Error('invalid_registry');
      return sites;
    } finally { await handle.close(); }
  }
  private async save(sites: Site[]) {
    const temporary = join(this.options.registry,`.sites-${randomUUID()}`);
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(sites)); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary,join(this.options.registry,'sites.json'));
    const directory = await open(this.options.registry,constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
  }
  async list() {
    const sites = await this.registry();
    // In-progress provisioning is never replayed automatically after a restart.
    return Promise.all(sites.map(async site => ({ ...site, siteType: site.siteType ?? (site.webServer === 'nginx' ? 'static' : 'files'), appActive:['node','python'].includes(site.siteType??'')?await this.command('systemctl',['is-active',nodeUnitName(site.id)]).then(v=>v.trim()==='active').catch(()=>false):site.siteType==='container'?await this.containerRunning(site).catch(()=>false):undefined, state: ['provisioning','updating'].includes(site.state) && this.runningSite !== site.id ? 'needs_inspection' : site.state })));
  }
  // Used only by the root migration worker while the global maintenance lock is held.
  async migrationInventory(){
    await this.queue;await Promise.all([...this.fileQueues.values()].map(p=>p.catch(()=>{})));
    const sites=await this.list();
    for(const site of sites){
      if(!['ready','disabled'].includes(site.state)||site.application&&site.application.stage!=='complete')throw Error('migration_site_incomplete');
      if(site.webServer==='nginx'){
        const config=await readFile(join(this.options.nginx,`devone-${site.id}.conf`),'utf8');
        if(this.digest(config)!==site.configHash||config!==this.configuration(site))throw Error('migration_custom_configuration');
      }
      const expected=site.siteType==='php'?phpPoolConfig(site,this.options.base):site.siteType==='node'?nodeUnitConfig(site,this.options.base):site.siteType==='python'?pythonUnitConfig(site,this.options.base):null;
      if(expected!==null&&await readFile(site.siteType==='php'?phpPoolPath(site.id,this.options.phpPoolDir):nodeUnitPath(site.id,this.options.nodeUnitDir),'utf8')!==expected)throw Error('migration_custom_configuration');
    }
    return sites;
  }
  migrationCreate(record:Site){
    if(!validRecord(record)||!['ready','disabled'].includes(record.state))return Promise.reject(Error('invalid_migration_site'));
    return this.serial(()=>this.provision(siteInput(record),record),record.id);
  }
  migrationActivate(record:Site,localOnly=false){
    if(!validRecord(record))return Promise.reject(Error('invalid_migration_site'));
    return this.serial(async()=>{
      const records=await this.registry(),site=records.find(s=>s.id===record.id);
      if(!site||site.state!=='disabled')throw Error('migration_target_changed');
      Object.assign(site,{aliases:record.aliases??[],waf:record.waf,application:record.application,tls:record.tls,certificateIssued:record.certificateIssued,state:record.state,createdAt:record.createdAt});
      if(site.siteType==='node'||site.siteType==='python')await this.writeConfig(nodeUnitPath(site.id,this.options.nodeUnitDir),site.siteType==='node'?nodeUnitConfig(site,this.options.base):pythonUnitConfig(site,this.options.base));
      if(site.webServer==='nginx'){const base=this.configuration(site),config=localOnly?base.replaceAll(' listen 80;',' listen 127.0.0.1:80;').replaceAll(' listen [::]:80;','').replaceAll(' listen 443 ssl;',' listen 127.0.0.1:443 ssl;').replaceAll(' listen [::]:443 ssl;',''):base;await this.writeConfig(join(this.options.nginx,`devone-${site.id}.conf`),config);site.configHash=this.digest(config);}
      await this.save(records);await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);
      if(site.siteType==='php'){await this.command('php-fpm8.3',['-t']);await this.command('systemctl',['reload','php8.3-fpm']);}
      if(['node','python','container'].includes(site.siteType??'')&&record.appActive){await this.command('systemctl',['daemon-reload']);const disabled=site.state==='disabled';if(disabled){site.state='ready';await this.save(records);}try{await this.lifecycle({siteId:site.id,action:'start',expectedRevision:site.revision??1});}finally{if(disabled){site.state='disabled';await this.save(records);}}}
      return site;
    },record.id);
  }
  migrationPublish(source:Site[]){
    return this.serial(async()=>{
      const records=await this.registry();
      for(const original of source){
        const site=records.find(s=>s.id===original.id);if(!site||!validRecord(original))throw Error('migration_target_changed');
        if(site.webServer!=='nginx')continue;
        const path=join(this.options.nginx,`devone-${site.id}.conf`);
        if(this.digest(await readFile(path,'utf8'))!==site.configHash)throw Error('migration_target_changed');
        const next=this.configuration(site);await this.writeConfig(path,next);site.configHash=this.digest(next);
      }
      await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);await this.save(records);
    });
  }
  // Read-only runtime acceptance: report actual host artifacts and service state.
  // A Node site without server.mjs is configured but not yet deployed; it is not
  // reported as a running application.
  async runtimeStatus(){
    const sites=(await this.registry()).filter(site=>['php','node','python','container'].includes(site.siteType??''));
    const runtimes=await Promise.all(sites.map(async site=>{
      const location=site.siteType==='php'?phpPoolPath(site.id,this.options.phpPoolDir):site.siteType==='container'?join(this.options.nginx,`devone-${site.id}.conf`):nodeUnitPath(site.id,this.options.nodeUnitDir);
      const config=await lstat(location).catch(()=>null);
      const configured=Boolean(config?.isFile()&&!config.isSymbolicLink());
      const unit=site.siteType==='php'?'php8.3-fpm':nodeUnitName(site.id);
      const active=site.siteType==='container'?await this.containerRunning(site).catch(()=>false):await this.command('systemctl',['is-active',unit]).then(v=>v.trim()==='active').catch(()=>false);
      const source=site.siteType==='node'||site.siteType==='python'||site.siteType==='container'?await lstat(join(this.options.base,site.id,'public',site.siteType==='node'?'server.mjs':site.siteType==='python'?'app.py':'index.html')).catch(()=>null):null;
      const sourcePresent=site.siteType==='node'||site.siteType==='python'||site.siteType==='container'?Boolean(source?.isFile()&&!source.isSymbolicLink()):null;
      return {siteId:site.id,type:site.siteType,configured,serviceActive:active,sourcePresent,
        status:!configured?'missing_configuration':['node','python','container'].includes(site.siteType??'')&&!sourcePresent?'awaiting_source':active?'running':'service_stopped'};
    }));
    return {checkedAt:new Date().toISOString(),runtimes,ok:runtimes.every(item=>item.configured&&(item.type!=='php'||item.serviceActive))};
  }
  private async containerRunning(site:Site):Promise<boolean>{
    const value=await this.command('docker',['inspect','--format','{{index .Config.Labels "devone.site"}} {{.State.Running}}',runtimeContainerName(site.id)]);
    return value.trim()===site.id+' true';
  }
  private serial<T>(work:()=>Promise<T>,siteId?:unknown) {
    const operation = this.queue.then(async()=>{
      this.runningSite = typeof siteId === 'string' ? siteId : null;
      try {return await work();}finally{this.runningSite=null;}
    });
    this.queue=operation.catch(()=>{});return operation;
  }
  // Advisory only: queued changes revalidate conflicts before mutation.
  async preflight(input: unknown) {
    const body = input as {domain?:unknown;webServer?:unknown;siteType?:unknown;runtimeVersion?:unknown;aliases?:unknown;siteId?:unknown;expectedRevision?:unknown} | null;
    if (!body || !['nginx','none'].includes(body.webServer as string)) throw new Error('invalid_web_server');
    const domain = validateDomain(body.domain);
    siteInput({domain,webServer:body.webServer,siteType:body.siteType,runtimeVersion:body.runtimeVersion});
    const aliases = body.aliases === undefined ? [] : body.aliases;
    if (!Array.isArray(aliases) || aliases.length > 20 || aliases.some(alias=>validateDomain(alias) !== alias)) throw new Error('invalid_aliases');
    const hosts = [domain,...aliases] as string[];
    if (new Set(hosts).size !== hosts.length || hosts.includes(this.options.panelDomain)) throw new Error('domain_in_use');
    const sites = await this.registry();
    const existing = body.siteId === undefined ? null : sites.find(site=>site.id === body.siteId);
    if (body.siteId !== undefined && (!existing || existing.revision !== body.expectedRevision || !['ready','disabled'].includes(existing.state) || existing.tls || existing.webServer !== body.webServer)) throw new Error('site_not_ready');
    if (sites.some(site=>site.id !== existing?.id && [site.domain,...(site.aliases ?? [])].some(name=>hosts.includes(name)))) throw new Error('domain_in_use');
    if (body.webServer === 'nginx') {
      const config = await this.command('nginx',['-T']);
      const ownPath = existing ? join(this.options.nginx,`devone-${existing.id}.conf`) : null;
      let own = false;
      const filtered = config.split('\n').filter(line=>{
        if (line.startsWith('# configuration file ')) own = ownPath !== null && line === `# configuration file ${ownPath}:`;
        return !own;
      }).join('\n');
      const names = [...filtered.matchAll(/\bserver_name\s+([^;]+);/g)].flatMap(match=>match[1].split(/\s+/).map(name=>name.replace(/^[\x27\x22]|[\x27\x22]$/g,'')));
      if (names.some(name=>hosts.some(host=>name === host || name.startsWith('~') || name.charCodeAt(0) === 36 || (name.startsWith('*.') && host.endsWith(name.slice(1))) || (name.startsWith('.') && (host === name.slice(1) || host.endsWith(name))) || (name.endsWith('.*') && host.startsWith(name.slice(0,-1)))))) throw new Error('domain_in_use');
    }
    return {available:true,hosts,webServer:body.webServer,advisory:true};
  }
  withReadySite<T>(siteId:string,work:()=>Promise<T>):Promise<T>{
    if(!/^site_[a-f0-9]{16}$/.test(siteId))return Promise.reject(Error("invalid_site"));
    return this.serial(async()=>{
      if(!(await this.registry()).some(s=>s.id===siteId&&s.state==="ready"))throw Error("database_site_not_ready");
      return work();
    },siteId);
  }
  installApp(input: unknown) {
    const body=input as {appId?:unknown;siteId?:unknown;domain?:unknown;expectedRevision?:unknown}|null;
    if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(k=>!["appId","siteId","domain","expectedRevision"].includes(k)))return Promise.reject(Error("invalid_app_install"));
    let app:ReturnType<typeof starter>;
    try{app=starter(body.appId);}catch(e){return Promise.reject(e);}
    if(body.siteId!==undefined && (typeof body.siteId!=="string"||!/^site_[a-f0-9]{16}$/.test(body.siteId)||!Number.isSafeInteger(body.expectedRevision)||body.domain!==undefined))return Promise.reject(Error("invalid_app_target"));
    if(body.siteId===undefined && (body.expectedRevision!==undefined||typeof body.domain!=="string"))return Promise.reject(Error("invalid_app_target"));
    // Queue behind already admitted file operations, and reserve the same queue for later ones.
    const siteId=typeof body.siteId==="string"?body.siteId:null;
    const previous=siteId?this.fileQueues.get(siteId):undefined;
    const operation=(previous??Promise.resolve()).catch(()=>{}).then(()=>this.serial(async()=>{
      const site=siteId?(await this.registry()).find(s=>s.id===siteId):await this.provision({domain:body.domain,webServer:"nginx",siteType:app.siteType,runtimeVersion:"runtimeVersion" in app?app.runtimeVersion:undefined});
      if(!site||site.state!=="ready"||site.webServer!=="nginx"||(site.siteType??"static")!==app.siteType)throw Error("app_target_incompatible");
      this.runningSite=site.id;
      if(siteId&&(site.revision??1)!==body.expectedRevision)throw Error("site_revision_conflict");
      const entries=await this.invokeWorker(site,{operation:"list",path:""});
      if(!Array.isArray(entries)||entries.length)throw Error("app_target_not_empty");
      const records=await this.registry(),record=records.find(s=>s.id===site.id)!;
      record.state="updating";await this.save(records);
      try{
        await this.invokeWorker(site,{operation:"create",path:app.entry,content:Buffer.from(starterSource(app.id)).toString("base64")});
        if(app.siteType==="php")await this.command("systemctl",["is-active","php8.3-fpm"]);
        record.state="ready";record.revision=(record.revision??1)+1;await this.save(records);
        if(app.siteType==="node")await this.lifecycle({siteId:site.id,action:"start",expectedRevision:record.revision});
        return {siteId:site.id,domain:site.domain,appId:app.id,version:app.version};
      }catch{
        record.state="needs_inspection";await this.save(records);
        throw Error("app_install_requires_inspection");
      }
    },siteId));
    if(siteId)this.fileQueues.set(siteId,operation);
    return operation.finally(()=>{if(siteId&&this.fileQueues.get(siteId)===operation)this.fileQueues.delete(siteId);});
  }
  installWordPress(value:unknown,deps:{prepare:()=>Promise<void>;database:(site:Site,input:WordPressInstall)=>Promise<unknown>}){
    const input=wordpressInput(value),siteId=input.siteId;
    const previous=siteId?this.fileQueues.get(siteId):undefined;
    const operation=(previous??Promise.resolve()).catch(()=>{}).then(()=>this.serial(async()=>{
      let site:Site|undefined;
      const all=await this.registry();
      if(all.some(s=>s.application?.id===input.id))throw Error('wordpress_already_recorded');
      if(siteId){
        site=all.find(s=>s.id===siteId);
        if(!site||site.state!=='ready'||site.webServer!=='nginx'||site.siteType!=='php'||site.runtimeVersion!=='8.3'||site.application)throw Error('app_target_incompatible');
        if((site.revision??1)!==input.expectedRevision)throw Error('site_revision_conflict');
        const entries=await this.invokeWorker(site,{operation:'list',path:''});
        if(!Array.isArray(entries)||entries.length)throw Error('app_target_not_empty');
      }else await this.preflight({domain:input.domain,webServer:'nginx',siteType:'php',runtimeVersion:'8.3'});
      await deps.prepare();
      if(!site)site=await this.provision({domain:input.domain,webServer:'nginx',siteType:'php',runtimeVersion:'8.3'});
      this.runningSite=site.id;
      const passwd=(await this.command('getent',['passwd',site.user])).trim().split(':');
      if(passwd[0]!==site.user||Number(passwd[2])!==site.uid||Number(passwd[3])!==site.gid||passwd[5]!==join(this.options.base,site.id)||passwd[6]!=='/usr/sbin/nologin')throw Error('site_identity_changed');
      const records=await this.registry(),record=records.find(s=>s.id===site!.id)!;
      const home=join(this.options.base,site.id),publicRoot=join(home,'public'),stage=join(home,'.wordpress-'+input.id),backup=join(home,'.wordpress-empty-'+input.id);
      record.application={id:input.id,appId:'wordpress',version:wordpressRelease.version,databaseId:input.databaseId,sourceRevision:soundwerksRelease.commit,stage:'database'};
      record.state='updating';await this.save(records);
      let moved=false,published=false;
      let previousConfig:string|undefined,previousHash:string|undefined;
      const configPath=join(this.options.nginx,`devone-${site.id}.conf`);
      try{
        const parent=await lstat(home);
        if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o022)||(this.options.requireRoot!==false&&parent.uid!==0))throw Error('unsafe_site_home');
        await deps.database(site,input);
        await mkdir(stage,{mode:0o750});await (this.options.ownership??chown)(stage,site.uid!,site.gid!);
        await this.command('setfacl',['-m','u:www-data:rx,d:u:www-data:rx',stage]);
        record.application.stage='installing';await this.save(records);
        await (this.options.wordpressWorker??runWordPressWorker)(site,stage,input);
        record.application.stage='publishing';await this.save(records);
        // Existing sites may use an older managed PHP template. Upgrade only
        // this unchanged, root-owned vhost before publishing WordPress files.
        const config=await open(configPath,constants.O_RDONLY|constants.O_NOFOLLOW);
        try{
          const info=await config.stat();if(!info.isFile()||info.nlink!==1||info.size>65536||(this.options.requireRoot!==false&&info.uid!==0))throw Error('unsafe_site_config');
          const current=await config.readFile('utf8');if(!record.configHash||this.digest(current)!==record.configHash)throw Error('site_config_changed');
          previousConfig=current;previousHash=record.configHash;
        }finally{await config.close();}
        const desired=this.configuration(record);
        await this.writeConfig(configPath,desired);await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);
        record.configHash=this.digest(desired);await this.save(records);
        const rootInfo=await lstat(publicRoot);
        if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||(await readdir(publicRoot)).length)throw Error('app_target_not_empty');
        await rename(publicRoot,backup);moved=true;
        await rename(stage,publicRoot);published=true;
        record.application.stage='verifying';await this.save(records);
        if(this.options.wordpressHealth)await this.options.wordpressHealth(site);
        else{
          const page=await this.command('curl',['--fail','--silent','--show-error','--max-time','15','--max-filesize','262144','--noproxy','*','--resolve',site.domain+':'+(site.tls?'443':'80')+':127.0.0.1',(site.tls?'https':'http')+'://'+site.domain+'/wp-login.php']);
          if(!page.includes('id="loginform"')||!page.includes('name="log"'))throw Error('wordpress_health_failed');
        }
        record.application.stage='complete';record.state='ready';record.revision=(record.revision??1)+1;await this.save(records);
        await rmdir(backup).catch(()=>{});
        return {siteId:site.id,domain:site.domain,appId:'wordpress',id:input.id,version:wordpressRelease.version};
      }catch{
        // Restore only our empty document root. Keep database and staged files for
        // inspection; never DROP SQL resources or recursively delete site data.
        if(moved){try{if(published)await rename(publicRoot,stage);await rename(backup,publicRoot);}catch{}}
        if(previousConfig!==undefined){try{await this.writeConfig(configPath,previousConfig);await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);record.configHash=previousHash;}catch{}}
        record.state='needs_inspection';await this.save(records);throw Error('wordpress_install_requires_inspection');
      }
    },siteId));
    if(siteId)this.fileQueues.set(siteId,operation);
    return operation.finally(()=>{if(siteId&&this.fileQueues.get(siteId)===operation)this.fileQueues.delete(siteId);});
  }
  installCms(value:unknown){
    const input=cmsInput(value),siteId=input.siteId;
    const previous=siteId?this.fileQueues.get(siteId):undefined;
    const operation=(previous??Promise.resolve()).catch(()=>{}).then(()=>this.serial(async()=>{
      const all=await this.registry();if(all.some(s=>s.application?.id===input.id))throw Error('cms_already_recorded');
      const site=siteId?all.find(s=>s.id===siteId):await this.provision({domain:input.domain,webServer:'nginx',siteType:'node',runtimeVersion:'22'});
      if(!site||site.state!=='ready'||site.siteType!=='node'||site.runtimeVersion!=='22'||site.webServer!=='nginx'||site.application)throw Error('app_target_incompatible');
      if(siteId&&(site.revision??1)!==input.expectedRevision)throw Error('site_revision_conflict');
      this.runningSite=site.id;
      const entries=await this.invokeWorker(site,{operation:'list',path:''});if(!Array.isArray(entries)||entries.length)throw Error('app_target_not_empty');
      if(await this.command('systemctl',['is-active',nodeUnitName(site.id)]).then(s=>s.trim()==='active').catch(()=>false))throw Error('cms_runtime_must_be_stopped');
      const passwd=(await this.command('getent',['passwd',site.user])).trim().split(':');if(passwd[0]!==site.user||Number(passwd[2])!==site.uid||Number(passwd[3])!==site.gid||passwd[5]!==join(this.options.base,site.id)||passwd[6]!=='/usr/sbin/nologin')throw Error('site_identity_changed');
      const home=join(this.options.base,site.id),data=join(home,'data'),stage=join(home,'.cms-'+input.id),publicRoot=join(home,'public'),backup=join(home,'.cms-empty-'+input.id);
      if(await lstat(data).then(()=>true).catch(e=>{if(e.code==='ENOENT')return false;throw e;}))throw Error('cms_private_data_exists');
      const unit=nodeUnitPath(site.id,this.options.nodeUnitDir),file=await open(unit,constants.O_RDONLY|constants.O_NOFOLLOW);let previousUnit:string;
      try{const st=await file.stat();if(!st.isFile()||st.nlink!==1||st.size>65536||(this.options.requireRoot!==false&&st.uid!==0))throw Error('unsafe_site_config');previousUnit=await file.readFile('utf8');if(previousUnit!==nodeUnitConfig(site,this.options.base))throw Error('cms_runtime_config_changed');}finally{await file.close();}
      const records=await this.registry(),record=records.find(s=>s.id===site.id)!;
      record.application={id:input.id,appId:'devone-cms-v2',version:cmsRelease.version,stage:'installing'};record.state='updating';await this.save(records);
      let moved=false,published=false,unitChanged=false;
      try{
        const parent=await lstat(home);if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o022)||(this.options.requireRoot!==false&&parent.uid!==0))throw Error('unsafe_site_home');
        await mkdir(data,{mode:0o700});await (this.options.ownership??chown)(data,site.uid!,site.gid!);
        await mkdir(stage,{mode:0o750});await (this.options.ownership??chown)(stage,site.uid!,site.gid!);
        await (this.options.cmsWorker??runCmsWorker)(site,stage,data,input);
        record.application.stage='publishing';await this.save(records);
        const rootInfo=await lstat(publicRoot);if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||(await readdir(publicRoot)).length)throw Error('app_target_not_empty');
        await rename(publicRoot,backup);moved=true;await rename(stage,publicRoot);published=true;
        // Only refresh the exact managed unit checked above; retain manual changes.
        if(await readFile(unit,'utf8')!==previousUnit)throw Error('cms_runtime_config_changed');
        await this.writeConfig(unit,nodeUnitConfig({...site,application:record.application},this.options.base));unitChanged=true;await this.command('systemctl',['daemon-reload']);
        record.application.stage='verifying';await this.save(records);await this.command('systemctl',['enable','--now',nodeUnitName(site.id)]);
        if(this.options.cmsHealth)await this.options.cmsHealth(site);
        else{
          let healthy=false;for(let i=0;i<20;i++){try{
            const body=await this.command('curl',['--fail','--silent','--show-error','--max-time','3','--max-filesize','16384','--noproxy','*','http://127.0.0.1:'+nodeSitePort(site.id)+'/api/health']);
            const result=JSON.parse(body);
            const status=JSON.parse(await this.command('curl',['--fail','--silent','--show-error','--max-time','3','--max-filesize','16384','--noproxy','*','http://127.0.0.1:'+nodeSitePort(site.id)+'/api/install/status']));
            if(result.ok===true&&result.product==='DevOne CMS'&&result.version===cmsRelease.version&&status.installed===true&&status.siteUrl===site.domain&&(await this.command('systemctl',['is-active',nodeUnitName(site.id)])).trim()==='active'){healthy=true;break;}
          }catch{}await new Promise(r=>setTimeout(r,250));}
          if(!healthy)throw Error('cms_health_failed');
          const page=await this.command('curl',['--fail','--silent','--show-error','--max-time','10','--max-filesize','262144','--noproxy','*','--resolve',site.domain+':'+(site.tls?'443':'80')+':127.0.0.1',(site.tls?'https':'http')+'://'+site.domain+'/']);if(!page.includes('/assets/'))throw Error('cms_health_failed');
        }
        record.application.stage='complete';record.state='ready';record.revision=(record.revision??1)+1;await this.save(records);await rmdir(backup).catch(()=>{});
        return {id:input.id,siteId:site.id,domain:site.domain,appId:'devone-cms-v2',version:cmsRelease.version,preview:true};
      }catch{
        if(unitChanged){await this.command('systemctl',['disable','--now',nodeUnitName(site.id)]).catch(()=>{});try{await this.writeConfig(unit,previousUnit);await this.command('systemctl',['daemon-reload']);}catch{}}
        if(moved){try{if(published)await rename(publicRoot,stage);await rename(backup,publicRoot);}catch{}}
        record.state='needs_inspection';await this.save(records);throw Error('cms_install_requires_inspection');
      }
    },siteId));
    if(siteId)this.fileQueues.set(siteId,operation);
    return operation.finally(()=>{if(siteId&&this.fileQueues.get(siteId)===operation)this.fileQueues.delete(siteId);});
  }
  installSoundwerks(value:unknown,deps:{
    prepare:()=>Promise<void>;
    database:(site:Site,input:SoundwerksInstall)=>Promise<unknown>;
  }){
    const input=soundwerksInput(value),siteId=input.siteId;
    const previous=siteId?this.fileQueues.get(siteId):undefined;
    const operation=(previous??Promise.resolve()).catch(()=>{}).then(()=>this.serial(async()=>{
      const all=await this.registry();
      if(all.some(s=>s.application?.id===input.id))throw Error('soundwerks_already_recorded');
      let site=siteId?all.find(s=>s.id===siteId):undefined;
      if(siteId){
        if(!site||site.state!=='ready'||site.siteType!=='node'||site.runtimeVersion!=='22'||
          site.webServer!=='nginx'||site.application)throw Error('app_target_incompatible');
        if((site.revision??1)!==input.expectedRevision)throw Error('site_revision_conflict');
        const entries=await this.invokeWorker(site,{operation:'list',path:''});
        if(!Array.isArray(entries)||entries.length)throw Error('app_target_not_empty');
      }else await this.preflight({domain:input.domain,webServer:'nginx',siteType:'node',runtimeVersion:'22'});
      await deps.prepare();
      if(!site)site=await this.provision({domain:input.domain,webServer:'nginx',siteType:'node',runtimeVersion:'22'});
      if(!site||!site.uid||!site.gid)throw Error('app_target_incompatible');
      this.runningSite=site.id;
      const passwd=(await this.command('getent',['passwd',site.user])).trim().split(':');
      if(passwd[0]!==site.user||Number(passwd[2])!==site.uid||Number(passwd[3])!==site.gid||
        passwd[5]!==join(this.options.base,site.id)||passwd[6]!=='/usr/sbin/nologin')throw Error('site_identity_changed');
      if(await this.command('systemctl',['is-active',nodeUnitName(site.id)]).then(v=>v.trim()==='active').catch(()=>false))
        throw Error('soundwerks_runtime_must_be_stopped');
      const home=join(this.options.base,site.id),data=join(home,'data');
      const stage=join(home,'.soundwerks-'+input.id),publicRoot=join(home,'public'),backup=join(home,'.soundwerks-empty-'+input.id);
      if(await lstat(data).then(()=>true).catch(e=>{if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}))
        throw Error('soundwerks_private_data_exists');
      const unit=nodeUnitPath(site.id,this.options.nodeUnitDir);
      const file=await open(unit,constants.O_RDONLY|constants.O_NOFOLLOW);
      let previousUnit:string;
      try{
        const info=await file.stat();
        if(!info.isFile()||info.nlink!==1||info.size>65536||
          (this.options.requireRoot!==false&&info.uid!==0))throw Error('unsafe_site_config');
        previousUnit=await file.readFile('utf8');
        if(previousUnit!==nodeUnitConfig(site,this.options.base))throw Error('soundwerks_runtime_config_changed');
      }finally{await file.close();}
      const records=await this.registry(),record=records.find(r=>r.id===site!.id)!;
      record.application={id:input.id,appId:'creative-soundwerks',version:soundwerksRelease.version,
        databaseId:input.databaseId,stage:'database'};
      record.state='updating';await this.save(records);
      const token=randomBytes(32).toString('hex');
      let moved=false,published=false,unitChanged=false;
      try{
        const homeInfo=await lstat(home);
        if(!homeInfo.isDirectory()||homeInfo.isSymbolicLink()||(homeInfo.mode&0o022)||
          (this.options.requireRoot!==false&&homeInfo.uid!==0))throw Error('unsafe_site_home');
        await deps.database(site,input);
        await mkdir(data,{mode:0o700});
        await (this.options.ownership??chown)(data,site.uid,site.gid);
        await mkdir(stage,{mode:0o750});
        await (this.options.ownership??chown)(stage,site.uid,site.gid);
        record.application.stage='installing';await this.save(records);
        await (this.options.soundwerksWorker??runSoundwerksWorker)(site,stage,data,input,token,nodeSitePort(site.id));
        record.application.stage='publishing';await this.save(records);
        const rootInfo=await lstat(publicRoot);
        if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()||(await readdir(publicRoot)).length)
          throw Error('app_target_not_empty');
        await rename(publicRoot,backup);moved=true;
        await rename(stage,publicRoot);published=true;
        if(await readFile(unit,'utf8')!==previousUnit)throw Error('soundwerks_runtime_config_changed');
        await this.writeConfig(unit,nodeUnitConfig({...site,application:record.application},this.options.base));
        unitChanged=true;await this.command('systemctl',['daemon-reload']);
        record.application.stage='verifying';await this.save(records);
        await this.command('systemctl',['enable','--now',nodeUnitName(site.id)]);
        if(this.options.soundwerksBootstrap)await this.options.soundwerksBootstrap(site,input,token);
        else{
          const local='http://127.0.0.1:'+nodeSitePort(site.id);
          let healthy=false;
          for(let i=0;i<40;i++){
            try{
              const response=await fetch(local+'/api/health',{signal:AbortSignal.timeout(3000)});
              if(response.ok&&(await response.json() as {ok?:boolean}).ok===true){healthy=true;break;}
            }catch{}
            await new Promise(resolve=>setTimeout(resolve,500));
          }
          if(!healthy)throw Error('soundwerks_health_failed');
          const response=await fetch(local+'/api/setup/initialize',{
            method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({displayName:input.adminUsername,email:input.email,
              password:input.adminPassword,setupToken:token}),
            signal:AbortSignal.timeout(10000)
          });
          if(!response.ok)throw Error('soundwerks_admin_setup_failed');
        }
        if(this.options.soundwerksHealth)await this.options.soundwerksHealth(site);
        else{
          const local='http://127.0.0.1:'+nodeSitePort(site.id);
          const response=await fetch(local+'/api/setup/status',{signal:AbortSignal.timeout(5000)});
          if(!response.ok)throw Error('soundwerks_health_failed');
          const status=await response.json() as {required?:boolean;stage?:string};
          if(status.required!==false||status.stage!=='complete')throw Error('soundwerks_health_failed');
          const page=await fetch(local+'/',{signal:AbortSignal.timeout(5000)});
          if(!page.ok||!(await page.text()).includes('Creative Soundwerks'))throw Error('soundwerks_health_failed');
          if((await this.command('systemctl',['is-active',nodeUnitName(site.id)])).trim()!=='active')
            throw Error('soundwerks_health_failed');
        }
        record.application.stage='complete';record.state='ready';
        record.revision=(record.revision??1)+1;await this.save(records);
        await rmdir(backup).catch(()=>{});
        return {id:input.id,siteId:site.id,domain:site.domain,appId:'creative-soundwerks',
          version:soundwerksRelease.version,preview:true};
      }catch{
        if(unitChanged){
          await this.command('systemctl',['disable','--now',nodeUnitName(site.id)]).catch(()=>{});
          try{await this.writeConfig(unit,previousUnit);await this.command('systemctl',['daemon-reload']);}catch{}
        }
        if(moved){try{if(published)await rename(publicRoot,stage);await rename(backup,publicRoot);}catch{}}
        record.state='needs_inspection';await this.save(records);
        throw Error('soundwerks_install_requires_inspection');
      }
    },siteId));
    if(siteId)this.fileQueues.set(siteId,operation);
    return operation.finally(()=>{
      if(siteId&&this.fileQueues.get(siteId)===operation)this.fileQueues.delete(siteId);
    });
  }
  async soundwerksUpdateStatus(id:string){
    if(!/^app_[a-f0-9]{16}$/.test(id))throw Error('invalid_soundwerks_update');
    const registry=await this.registry();
    const site=registry.find(s=>s.application?.id===id&&s.application.appId==='creative-soundwerks');
    if(!site)throw Error('soundwerks_installation_not_found');
    const currentSha=site.application!.sourceRevision??soundwerksRelease.commit;
    const {checkSoundwerksRelease}=await import('./soundwerks-updates.js');
    const remote=await checkSoundwerksRelease();
    return {siteId:site.id,domain:site.domain,state:site.state,
      revision:site.revision??1,currentSha,latestSha:remote.latestSha,
      updateAvailable:currentSha!==remote.latestSha,approved:remote.approved,
      checks:remote.checks,workflowUrl:remote.workflowUrl};
  }

  async updateSoundwerks(value:unknown,deps:{
    verify?:(sha:string)=>Promise<unknown>;
  }={}){
    const input=soundwerksUpdateInput(value);
    // The same serialization lock used for site operations prevents concurrent
    // updates, migrations and file mutations on this hosted website.
    return this.serial(async()=>{
      const records=await this.registry();
      const site=records.find(s=>s.id===input.siteId&&s.application?.id===input.id);
      if(!site||site.state!=='ready'||site.application?.appId!=='creative-soundwerks'||
       site.application.stage!=='complete'||site.siteType!=='node'||site.runtimeVersion!=='22'||
       !site.uid||!site.gid)throw Error('soundwerks_update_site_unavailable');
      if((site.revision??1)!==input.expectedRevision)throw Error('site_revision_conflict');
      const previousSha=site.application.sourceRevision??soundwerksRelease.commit;
      if(previousSha===input.targetSha)throw Error('soundwerks_already_current');
      await (deps.verify??verifySoundwerksTarget)(input.targetSha);
      const home=join(this.options.base,site.id);
      const data=join(home,'data');
      const current=join(home,'public');
      const now=Date.now();
      const stage=join(home,'.soundwerks-update-'+input.targetSha.slice(0,12)+'-'+now);
      const retained=join(home,'.soundwerks-previous-'+previousSha.slice(0,12)+'-'+now);
      const dumpDir=join(data,'update-backups');
      const backup=join(dumpDir,'db-'+input.targetSha.slice(0,12)+'-'+now+'.dump');
      const unit=nodeUnitName(site.id);
      this.runningSite=site.id;
      const passwd=(await this.command('getent',['passwd',site.user])).trim().split(':');
      if(passwd[0]!==site.user||Number(passwd[2])!==site.uid||Number(passwd[3])!==site.gid||
       passwd[5]!==home||passwd[6]!=='/usr/sbin/nologin')throw Error('site_identity_changed');
      const stat=await lstat(home);
      const appStat=await lstat(current);
      const dataStat=await lstat(data);
      if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o022)||
       !appStat.isDirectory()||appStat.isSymbolicLink()||
       !dataStat.isDirectory()||dataStat.isSymbolicLink())throw Error('unsafe_soundwerks_update_path');
      const cfg=await lstat(join(data,'.env'));
      if(!cfg.isFile()||cfg.isSymbolicLink()||(cfg.mode&0o077))throw Error('unsafe_soundwerks_config');
      const unitPath=nodeUnitPath(site.id,this.options.nodeUnitDir);
      if(await readFile(unitPath,'utf8')!==nodeUnitConfig(site,this.options.base))
       throw Error('soundwerks_runtime_config_changed');
      const installWorker=this.options.soundwerksUpdateWorker??runSoundwerksUpdateWorker;
      // Existing media and .env stay in /data and are NEVER copied into the source tree.
      await mkdir(dumpDir,{mode:0o700});
      await (this.options.ownership??chown)(dumpDir,site.uid,site.gid);
      const dumpInfo=await lstat(dumpDir);
      if(!dumpInfo.isDirectory()||dumpInfo.isSymbolicLink())throw Error('unsafe_soundwerks_backup_path');
      await mkdir(stage,{mode:0o750});
      await (this.options.ownership??chown)(stage,site.uid,site.gid);
      site.state='updating';await this.save(records);
      let stopped=false,dumped=false,migrationStarted=false,renamed=false,published=false;
      try{
       await installWorker(site,stage,data,backup,input.targetSha,'build');
       // Stop writes BEFORE pg_dump; this is a maintenance window for staging.
       await this.command('systemctl',['stop',unit]);stopped=true;
       await installWorker(site,stage,data,backup,input.targetSha,'backup');dumped=true;
       migrationStarted=true;
       await installWorker(site,stage,data,backup,input.targetSha,'migrate');
       await rename(current,retained);renamed=true;
       await rename(stage,current);published=true;
       await this.command('systemctl',['start',unit]);
       if(this.options.soundwerksUpdateHealth)await this.options.soundwerksUpdateHealth(site);
       else{
        const base='http://127.0.0.1:'+nodeSitePort(site.id);
        let healthy=false;
        for(let i=0;i<35;i++){
         try{
          const [api,page]=await Promise.all([
            fetch(base+'/api/setup/status',{signal:AbortSignal.timeout(3000)}),
            fetch(base+'/',{signal:AbortSignal.timeout(3000)})
          ]);
          if(api.ok&&page.ok&&(await api.json() as {stage?:string}).stage==='complete'&&
            (await page.text()).includes('Creative Soundwerks')&&
            (await this.command('systemctl',['is-active',unit])).trim()==='active'){healthy=true;break;}
         }catch{}
         await new Promise(resolve=>setTimeout(resolve,700));
        }
        if(!healthy)throw Error('soundwerks_update_health_failed');
       }
       site.application.sourceRevision=input.targetSha;
       site.state='ready';site.revision=(site.revision??1)+1;
       await this.save(records);
       return {id:site.application.id,siteId:site.id,domain:site.domain,
        currentSha:input.targetSha,previousSha,backupAvailable:dumped};
      }catch(error){
       let recovered=true;
       if(stopped){
        try{await this.command('systemctl',['stop',unit]);}catch{recovered=false;}
        if(renamed){
         try{
          if(published)await rename(current,stage);
          await rename(retained,current);
         }catch{recovered=false;}
        }
        if(dumped&&migrationStarted){
         try{await installWorker(site,stage,data,backup,input.targetSha,'restore');}catch{recovered=false;}
        }
        try{await this.command('systemctl',['start',unit]);}catch{recovered=false;}
        if(this.options.soundwerksUpdateHealth){
         try{await this.options.soundwerksUpdateHealth(site);}catch{recovered=false;}
        }
       }
       site.state=recovered?'ready':'needs_inspection';
       await this.save(records);
       if(!recovered)throw Error('soundwerks_update_requires_inspection');
       if(!stopped)throw Error('soundwerks_update_build_failed');
       throw Error('soundwerks_update_rolled_back');
      }
    },input.siteId);
  }

  create(input: unknown) { return this.serial(()=>this.provision(input)); }
  private async provision(input: unknown,restore?:Site) {
    const {domain,webServer,siteType,runtimeVersion} = siteInput(input);
    const sites = await this.registry();
    if (domain === this.options.panelDomain || sites.some(site => [site.domain,...(site.aliases ?? [])].includes(domain))) throw new Error('domain_in_use');
    if (sites.length >= 100) throw new Error('site_limit');
    if(siteType==='php'){
      if((await this.command('systemctl',['is-active','php8.3-fpm']).catch(()=>'' )).trim()!=='active')
        throw Error('php83_runtime_not_running');
    }
    if(siteType==='python'){
      const version=await this.command('python3.12',['--version']).catch(()=>'');
      if(!/^Python 3\.12\./.test(version.trim()))throw Error('python312_runtime_not_available');
    }
    if(siteType==='container'){
      const status=await this.command('systemctl',['is-active','docker']).catch(()=>'');
      if(status.trim()!=='active')throw Error('docker_runtime_not_running');
    }
    if(siteType==='node'){
      if(!/^v22\./.test((await this.command('node',['--version']).catch(()=>'')).trim()))
        throw Error('node22_runtime_not_available');
    }
    if (webServer === 'nginx') {
      // Refuse duplicate or wildcard ownership anywhere in effective configuration.
      const config = await this.command('nginx',['-T']);
      const names = [...config.matchAll(/\bserver_name\s+([^;]+);/g)].flatMap(match => match[1].split(/\s+/).map(name => name.replace(/^['"]|['"]$/g,'')));
      if (names.some(name => name === domain || name.startsWith('~') || name.startsWith('$') || (name.startsWith('*.') && domain.endsWith(name.slice(1))) || (name.startsWith('.') && (domain === name.slice(1) || domain.endsWith(name))) || (name.endsWith('.*') && domain.startsWith(name.slice(0,-1))))) throw new Error('domain_in_use');
    }
    let id = restore?.id??`site_${randomBytes(8).toString('hex')}`;
    if(restore&&sites.some(s=>s.id===id))throw Error('migration_target_changed');
    if(['node','python','container'].includes(siteType)){
      let retries=0;
      while(sites.some(other=>['node','python','container'].includes(other.siteType??'')&&nodeSitePort(other.id)===nodeSitePort(id))){
        if(restore)throw Error('site_port_unavailable');
        if(++retries>20)throw Error('site_port_unavailable');
        id=`site_${randomBytes(8).toString('hex')}`;
      }
    }
    const site: Site = {id,domain,user:`dvs_${id.slice(5)}`,webServer,siteType,...(runtimeVersion?{runtimeVersion}:{}),state:'provisioning',createdAt:restore?.createdAt??new Date().toISOString(),aliases:restore?.aliases??[],revision:1,...(restore?{waf:restore.waf,application:restore.application}:{})};
    this.runningSite = id;
    sites.push(site); await this.save(sites);
    let ownedConfig: string | undefined;
    let runtimeConfig: string | undefined;
    try {
      await this.command('useradd',['--user-group','--no-create-home','--home-dir',join(this.options.base,id),'--shell','/usr/sbin/nologin',site.user]);
      const passwd = (await this.command('getent',['passwd',site.user])).trim().split(':');
      site.uid = Number(passwd[2]); site.gid = Number(passwd[3]);
      if (passwd[0] !== site.user || !Number.isInteger(site.uid) || site.uid < 1000 || !Number.isInteger(site.gid) || site.gid < 1000 || passwd[5] !== join(this.options.base,id) || passwd[6] !== '/usr/sbin/nologin') throw new Error('invalid_site_identity');
      await mkdir(this.options.base,{recursive:true,mode:0o755});
      const base = await lstat(this.options.base);
      if (!base.isDirectory() || base.isSymbolicLink() || (base.mode & 0o022) || (this.options.requireRoot !== false && base.uid !== 0)) throw new Error('unsafe_site_base');
      const home = join(this.options.base,id), publicRoot = join(home,'public');
      await mkdir(home,{mode:0o750}); await (this.options.ownership ?? chown)(home,process.getuid!(),site.gid);
      await mkdir(publicRoot,{mode:0o750}); await (this.options.ownership ?? chown)(publicRoot,site.uid,site.gid);
      if (webServer === 'nginx') {
        await this.command('setfacl',['-m','u:www-data:rx',home]);
        await this.command('setfacl',['-m','u:www-data:rx,d:u:www-data:rx',publicRoot]);
        if(siteType==='php'){
          await this.command('systemctl',['is-active','php8.3-fpm']);
          runtimeConfig=phpPoolPath(id,this.options.phpPoolDir);
          const pool=await open(runtimeConfig,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o644);
          try{await pool.writeFile(phpPoolConfig(site,this.options.base));await pool.sync();}finally{await pool.close();}
          await this.command('php-fpm8.3',['-t']);
          await this.command('systemctl',['reload','php8.3-fpm']);
        }else if(siteType==='node'||siteType==='python'){
          runtimeConfig=nodeUnitPath(id,this.options.nodeUnitDir);
          const unit=await open(runtimeConfig,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o644);
          try{await unit.writeFile(siteType==='node'?nodeUnitConfig(site,this.options.base):pythonUnitConfig(site,this.options.base));await unit.sync();}finally{await unit.close();}
          await this.command('systemctl',['daemon-reload']);
          // Start only after the website author uploads server.mjs or app.py.
        }
        const destination = join(this.options.nginx,`devone-${id}.conf`);
        // Exclusive creation never replaces host-owned configurations.
        const config = await open(destination,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o644);
        ownedConfig = destination;
        try { const content = this.configuration(restore?{...site,state:'disabled'}:site); await config.writeFile(content); await config.sync(); site.configHash = this.digest(content); } finally { await config.close(); }
        await this.command('nginx',['-t']); await this.command('systemctl',['reload','nginx']);
      }
      site.state = restore?'disabled':'ready'; await this.save(sites); return site;
    } catch (cause) {
      if(runtimeConfig){
        try{
          await rename(runtimeConfig,join(this.options.registry,`${id}.runtime-quarantine`));
          if(siteType==='php'){await this.command('php-fpm8.3',['-t']);await this.command('systemctl',['reload','php8.3-fpm']);}
          else{await this.command('systemctl',['disable',nodeUnitName(id)]).catch(()=>{});await this.command('systemctl',['daemon-reload']);}
        }catch{}
      }
      if (ownedConfig) {
        try { await rename(ownedConfig,join(this.options.registry,`${id}.nginx-quarantine`)); await this.command('nginx',['-t']); await this.command('systemctl',['reload','nginx']); } catch { /* Recovery needs operator inspection. */ }
      }
      site.state = 'needs_inspection'; await this.save(sites);
      // Preserve partial resources for inspection; never delete unknown host data.
      throw new Error('site_provisioning_requires_inspection',{cause});
    }
  }
  private digest(content: string) { return createHash('sha256').update(content).digest('hex'); }
  private configuration(site: Site) {
    const hosts = [site.domain,...(site.aliases ?? [])].join(' ');
    const challenge = ' location ^~ /.well-known/acme-challenge/ { root /var/www/devone-acme; try_files $uri =404; }\n';
    const policy=site.waf ?? defaultWafPolicy;
    const zone=site.state === 'disabled' ? '' : nginxWafZone(site.id,policy);
    const protection=nginxWafLocation(site.id,policy);
    const body = site.state === 'disabled' ? ' location / { return 410; }\n' : (['php','node','python','container'].includes(site.siteType??'')) ? runtimeNginxLocation(site,this.options.base,protection) : ` root ${join(this.options.base,site.id,'public')};\n index index.html;\n disable_symlinks on;\n add_header X-Content-Type-Options nosniff always;\n add_header Referrer-Policy strict-origin-when-cross-origin always;\n location / {\n${protection} try_files $uri $uri/ =404;\n }\n location ~ /\\. { deny all; }\n`;
    const http = `${zone}server {\n listen 80;\n listen [::]:80;\n server_name ${hosts};\n${challenge}${site.tls && site.state !== 'disabled' ? ' location / { return 301 https://$host$request_uri; }\n' : body}}\n`;
    if (!site.tls) return http;
    const certificate = join(this.options.certificates ?? '/etc/letsencrypt/live',`devone-${site.id}`);
    return http+`server {\n listen 443 ssl;\n listen [::]:443 ssl;\n server_name ${hosts};\n ssl_certificate ${certificate}/fullchain.pem;\n ssl_certificate_key ${certificate}/privkey.pem;\n ssl_protocols TLSv1.2 TLSv1.3;\n${body}}\n`;
  }
  async tlsStatus(siteId: unknown) {
    if (typeof siteId !== 'string' || !/^site_[a-f0-9]{16}$/.test(siteId)) throw new Error('invalid_site');
    const site = (await this.registry()).find(site=>site.id === siteId);
    if (!site) throw new Error('site_not_found');
    if (site.webServer !== 'nginx') return {siteId,enabled:false,status:'not_applicable',expiresAt:null,daysRemaining:null};
    const certificatePath = join(this.options.certificates ?? '/etc/letsencrypt/live',`devone-${site.id}`,'fullchain.pem');
    try {
      const certificate = new X509Certificate(await readFile(certificatePath));
      const expires = Date.parse(certificate.validTo);
      const coversDomains = [site.domain,...(site.aliases ?? [])].every(domain=>Boolean(certificate.checkHost(domain)));
      const daysRemaining = Number.isFinite(expires) ? Math.floor((expires-Date.now())/86400000) : null;
      const status = !coversDomains ? 'domain_mismatch' : daysRemaining === null ? 'invalid' : daysRemaining < 0 ? 'expired' : daysRemaining <= 30 ? 'expiring' : 'valid';
      return {siteId,enabled:site.tls === true,status,expiresAt:Number.isFinite(expires) ? new Date(expires).toISOString() : null,daysRemaining,coversDomains};
    } catch (error) {
      return {siteId,enabled:site.tls === true,status:(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid',expiresAt:null,daysRemaining:null};
    }
  }
  tls(input: unknown) { return this.serial(()=>this.certificate(input),(input as {siteId?:unknown}|null)?.siteId); }
  private async certificate(input: unknown) {
    const body = input as {siteId?:unknown;action?:unknown;expectedRevision?:unknown;email?:unknown;agreeTerms?:unknown} | null;
    if (!body || typeof body.siteId !== 'string' || !['issue','renew','disable'].includes(body.action as string) || !Number.isSafeInteger(body.expectedRevision)) throw new Error('invalid_tls_operation');
    if (body.action === 'issue' && (body.agreeTerms !== true || typeof body.email !== 'string' || body.email.length > 254 || !/^[a-zA-Z0-9][a-zA-Z0-9._+%-]*@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,63}$/.test(body.email))) throw new Error('invalid_tls_consent');
    const sites = await this.registry(),site = sites.find(site=>site.id === body.siteId);
    if (!site || site.state !== 'ready' || site.webServer !== 'nginx') throw new Error('site_not_ready');
    if ((site.revision ?? 1) !== body.expectedRevision) throw new Error('site_revision_conflict');
    if (body.action === 'renew' && !site.tls) throw new Error('invalid_tls_operation');
    const destination = join(this.options.nginx,`devone-${site.id}.conf`);
    const handle = await open(destination,constants.O_RDONLY | constants.O_NOFOLLOW);
    let previous: string;
    try {const stat=await handle.stat();if(!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (this.options.requireRoot !== false && stat.uid !== 0)) throw new Error('unsafe_site_config');previous=await handle.readFile('utf8');}finally{await handle.close();}
    if (!site.configHash || this.digest(previous) !== site.configHash) {
        // A prior delete attempt may have deliberately replaced the tracked
        // server block with the disabled/410 configuration before failing.
        // Permit only that exact generated configuration during delete recovery.
        const expectedRecovery = body.action === 'delete' && site.state === 'needs_inspection'
          ? this.configuration({...site,state:'disabled',tls:false}) : null;
        if (expectedRecovery === null || previous !== expectedRecovery) throw new Error('site_config_changed');
      }
    const before={...site};site.state='updating';await this.save(sites);
    try {
      // Include a challenge location before requesting, without changing other
      // virtual hosts or accepting a caller-supplied certificate path.
      site.state='ready';await this.writeConfig(destination,this.configuration(site));
      await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);
      const certName=`devone-${site.id}`;
      if (body.action === 'issue') await this.command('certbot',['certonly','--webroot','--webroot-path','/var/www/devone-acme','--cert-name',certName,'--non-interactive','--agree-tos','--email',body.email as string,'--keep-until-expiring','--renew-with-new-domains',...[site.domain,...(site.aliases ?? [])].flatMap(domain=>['-d',domain])]);
      else if(body.action === 'renew') await this.command('certbot',['renew','--cert-name',certName,'--non-interactive']);
      site.tls=body.action !== 'disable';
      if(body.action === 'issue') site.certificateIssued=true;
      await this.writeConfig(destination,this.configuration(site));await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);
      site.configHash=this.digest(this.configuration(site));site.revision=(before.revision ?? 1)+1;await this.save(sites);return site;
    } catch {
      try {await this.writeConfig(destination,previous);await this.command('nginx',['-t']);await this.command('systemctl',['reload','nginx']);}catch{ /* Inspection required. */ }
      Object.assign(site,before,{state:'needs_inspection'});await this.save(sites);throw new Error('site_tls_requires_inspection');
    }
  }
  // Every policy change is serialized with site creation, lifecycle and TLS.
  // A site can never control the DevOne panel's virtual host.
  setWaf(input:unknown) {
    return this.serial(()=>this.updateWaf(input),(input as {siteId?:unknown}|null)?.siteId);
  }
  private async updateWaf(input:unknown) {
    const body=input as {siteId?:unknown;expectedRevision?:unknown;policy?:unknown}|null;
    if(!body||typeof body.siteId!=="string"||!/^site_[a-f0-9]{16}$/.test(body.siteId)||
      !Number.isSafeInteger(body.expectedRevision)||Number(body.expectedRevision)<1)throw Error("invalid_waf_action");
    const policy=validateWaf(body.policy);
    const sites=await this.registry(),site=sites.find(item=>item.id===body.siteId);
    if(!site||site.webServer!=="nginx"||site.state!=="ready")throw Error("site_not_ready");
    if(site.domain===this.options.panelDomain)throw Error("invalid_site");
    if(site.revision!==body.expectedRevision)throw Error("site_revision_conflict");
    const destination=join(this.options.nginx,"devone-"+site.id+".conf");
    const handle=await open(destination,constants.O_RDONLY|constants.O_NOFOLLOW);
    let previous:string;
    try{
      const st=await handle.stat();
      if(!st.isFile()||st.nlink!==1||st.size>65536||(this.options.requireRoot!==false&&st.uid!==0))throw Error("unsafe_site_config");
      previous=await handle.readFile("utf8");
    }finally{await handle.close();}
    if(!site.configHash||this.digest(previous)!==site.configHash)throw Error("site_config_changed");
    const before={...site,waf:site.waf?{...site.waf}:undefined};
    site.state="updating";
    await this.save(sites);
    try{
      site.waf=policy;
      const next=this.configuration(site);
      await this.writeConfig(destination,next);
      await this.command("nginx",["-t"]);
      await this.command("systemctl",["reload","nginx"]);
      site.configHash=this.digest(next);
      site.revision=(before.revision??1)+1;
      site.state="ready";
      await this.save(sites);
      return {siteId:site.id,domain:site.domain,revision:site.revision,policy,engine:"nginx-native-rate-limit",webApplicationFirewall:false};
    }catch{
      let recovered=false;
      try{
        await this.writeConfig(destination,previous);
        await this.command("nginx",["-t"]);
        await this.command("systemctl",["reload","nginx"]);
        recovered=true;
      }catch{ /* Prevent silent claims of recovery; operator must inspect. */ }
      Object.assign(site,before,{state:recovered?before.state:"needs_inspection"});
      await this.save(sites);
      throw Error(recovered?"waf_apply_failed":"waf_requires_inspection");
    }
  }
  action(input: unknown) { return this.serial(()=>this.lifecycle(input),(input as {siteId?:unknown}|null)?.siteId); }
  private async lifecycle(input: unknown) {
    const body = input as {siteId?:unknown;action?:unknown;expectedRevision?:unknown;domain?:unknown;aliases?:unknown;confirmDomain?:unknown} | null;
    if (!body || typeof body.siteId !== 'string' || !['update','disable','enable','delete','start','stop'].includes(body.action as string) || !Number.isSafeInteger(body.expectedRevision)) throw new Error('invalid_site_action');
    const sites = await this.registry(), site = sites.find(site=>site.id === body.siteId);
    if (!site || (!['ready','disabled'].includes(site.state) && !(body.action === 'delete' && site.state === 'needs_inspection'))) throw new Error('site_not_ready');
    if ((site.revision ?? 1) !== body.expectedRevision) throw new Error('site_revision_conflict');
    if(body.action==='start'||body.action==='stop'){
      if(!['node','python','container'].includes(site.siteType??'')||site.state!=='ready')throw Error('site_runtime_not_available');
      const unit=nodeUnitName(site.id);
      if(body.action==='start'){
        const file=await lstat(join(this.options.base,site.id,'public',site.siteType==='node'?'server.mjs':site.siteType==='python'?'app.py':'index.html')).catch(()=>null);
        if(!file||!file.isFile()||file.isSymbolicLink()||file.size>1048576||file.uid!==site.uid)throw Error('runtime_entry_missing');
      }
      if(site.siteType==='container'){
        const container=runtimeContainerName(site.id);
        if(body.action==='start'){
          const existing=await this.command('docker',['inspect','--format','{{index .Config.Labels "devone.site"}}',container]).catch(()=>'');
          if(existing.trim() && existing.trim()!==site.id)throw Error('unsafe_container_ownership');
          if(existing.trim()===site.id)await this.command('docker',['start',container]);
          else await this.command('docker',dockerRunArgs(site,site.uid!,site.gid!,this.options.base));
        }else{
          if((await this.command('docker',['inspect','--format','{{index .Config.Labels "devone.site"}}',container]).catch(()=>'')).trim()===site.id)
            await this.command('docker',['stop',container]);
        }
      }else await this.command('systemctl',[body.action==='start'?'enable':'disable','--now',unit]);
      const active=site.siteType==='container'?await this.containerRunning(site).catch(()=>false):
        await this.command('systemctl',['is-active',unit]).then(value=>value.trim()==='active').catch(()=>false);
      if(body.action==='start'){
        if(!active)throw Error('runtime_not_healthy');
        let responding=false;
        for(let attempt=0;attempt<8;attempt++){
          try{
            // HTTP status may be 404/401 for real apps. A successful TCP/HTTP
            // handshake is enough to prove NGINX can reach the Node process.
            await fetch('http://127.0.0.1:'+nodeSitePort(site.id)+'/',{signal:AbortSignal.timeout(900)});
            responding=true;break;
          }catch{await new Promise(resolve=>setTimeout(resolve,300));}
        }
        if(!responding)throw Error('node_runtime_not_healthy');
      }
      return {...site,appActive:active};
    }
    const before = {...site,aliases:[...(site.aliases ?? [])]};
    if (body.action === 'delete' && body.confirmDomain !== site.domain) throw new Error('invalid_delete_confirmation');
    if (body.action === 'update' && site.tls) throw new Error('invalid_tls_domain_change');
    const domain = body.action === 'update' ? validateDomain(body.domain) : site.domain;
    const aliases = body.action === 'update' ? body.aliases : site.aliases ?? [];
    if (!Array.isArray(aliases) || aliases.length > 20 || aliases.some(alias=>validateDomain(alias) !== alias)) throw new Error('invalid_aliases');
    const hosts = [domain,...aliases];
    if (new Set(hosts).size !== hosts.length || hosts.includes(this.options.panelDomain) || sites.some(other=>other.id !== site.id && [other.domain,...(other.aliases ?? [])].some(host=>hosts.includes(host)))) throw new Error('domain_in_use');
    const destination = join(this.options.nginx,`devone-${site.id}.conf`);
    let previous: string | undefined;
    if (site.webServer === 'nginx') {
      const handle = await open(destination,constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (this.options.requireRoot !== false && stat.uid !== 0)) throw new Error('unsafe_site_config');
        previous = await handle.readFile('utf8');
      } finally { await handle.close(); }
      if (!site.configHash || this.digest(previous) !== site.configHash) throw new Error('site_config_changed');
      if (body.action === 'update') {
        const effective = await this.command('nginx',['-T']);
        // NGINX -T identifies each source file; exclude only the tracked one.
        let own = false; const lines: string[] = [];
        for (const line of effective.split('\n')) {
          if (line.startsWith('# configuration file ')) own = line === `# configuration file ${destination}:`;
          if (!own) lines.push(line);
        }
        const names = [...lines.join('\n').matchAll(/\bserver_name\s+([^;]+);/g)].flatMap(match=>match[1].split(/\s+/).map(name=>name.replace(/^['"]|['"]$/g,'')));
        if (names.some(name=>hosts.some(host=>name === host || name.startsWith('~') || name.startsWith('$') || name.startsWith('*.') && host.endsWith(name.slice(1)) || name.startsWith('.') && (host === name.slice(1) || host.endsWith(name)) || name.endsWith('.*') && host.startsWith(name.slice(0,-1))))) throw new Error('domain_in_use');
      }
    }
    site.state = 'updating'; await this.save(sites);
    let destructiveStarted = false;
    try {
      await this.fileQueues.get(site.id)?.catch(()=>{});
      site.domain = domain; site.aliases = aliases;
      site.state = body.action === 'disable' ? 'disabled' : body.action === 'enable' ? 'ready' : before.state;
      if (previous !== undefined) {
        if (body.action === 'delete') await rename(destination,join(this.options.registry,`${site.id}.deleted-nginx`));
        else await this.writeConfig(destination,this.configuration(site));
        await this.command('nginx',['-t']); await this.command('systemctl',['reload','nginx']);
        if (body.action !== 'delete') site.configHash = this.digest(this.configuration(site));
      }
      if (body.action === 'delete') {
        if(site.siteType==='php'){
          await rename(phpPoolPath(site.id,this.options.phpPoolDir),join(this.options.registry,`${site.id}.deleted-php`));
          await this.command('php-fpm8.3',['-t']);
          await this.command('systemctl',['reload','php8.3-fpm']);
        }else if(site.siteType==='node'||site.siteType==='python'){
          await this.command('systemctl',['stop',nodeUnitName(site.id)]);
          await this.command('systemctl',['disable',nodeUnitName(site.id)]);
          await rename(nodeUnitPath(site.id,this.options.nodeUnitDir),join(this.options.registry,`${site.id}.deleted-node`));
          await this.command('systemctl',['daemon-reload']);
        }else if(site.siteType==='container'){
          const container=runtimeContainerName(site.id);
          const label=await this.command('docker',['inspect','--format','{{index .Config.Labels "devone.site"}}',container]).catch(()=>'');
          if(label.trim()===site.id)await this.command('docker',['rm','-f',container]);
          else if(label.trim())throw Error('unsafe_container_ownership');
        }
        const home = join(this.options.base,site.id), stat = await lstat(home);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (this.options.requireRoot !== false && stat.uid !== 0)) throw new Error('unsafe_site_home');
        const passwd = (await this.command('getent',['passwd',site.user])).trim().split(':');
        if (passwd[0] !== site.user || Number(passwd[2]) !== site.uid || Number(passwd[3]) !== site.gid || passwd[5] !== home || passwd[6] !== '/usr/sbin/nologin') throw new Error('site_identity_changed');
        // userdel refuses an account with running processes. No force or -r:
        // contents are purged by the unprivileged worker; root only uses rmdir.
        destructiveStarted = true;
        const currentIdentity = (await this.command('getent',['passwd',site.user]).catch(()=>'' )).trim();
        if (currentIdentity) {
          const fields=currentIdentity.split(':');
          if(fields[0]!==site.user||Number(fields[2])!==site.uid||Number(fields[3])!==site.gid||fields[5]!==home||fields[6]!=='/usr/sbin/nologin') throw new Error('site_identity_changed');
          await this.command('userdel',[site.user]);
        }
        await this.invokeWorker(site,{operation:'purge',path:''});
        await rmdir(join(home,'public'));await rmdir(home);
        if(site.certificateIssued || site.tls) await this.command('certbot',['delete','--cert-name',`devone-${site.id}`,'--non-interactive']);
        sites.splice(sites.indexOf(site),1); await this.save(sites); return {ok:true,deleted:site.id};
      }
      site.revision = (before.revision ?? 1)+1; await this.save(sites); return site;
    } catch {
      if(body.action==='delete'&&!destructiveStarted){
        if(site.siteType==='php'){
          try{await rename(join(this.options.registry,`${site.id}.deleted-php`),phpPoolPath(site.id,this.options.phpPoolDir));await this.command('php-fpm8.3',['-t']);await this.command('systemctl',['reload','php8.3-fpm']);}catch{}
        }else if(site.siteType==='node'||site.siteType==='python'){
          try{await rename(join(this.options.registry,`${site.id}.deleted-node`),nodeUnitPath(site.id,this.options.nodeUnitDir));await this.command('systemctl',['daemon-reload']);await this.command('systemctl',['enable',nodeUnitName(site.id)]);}catch{}
        }
      }
      if (previous !== undefined) {
        try { await this.writeConfig(destination,destructiveStarted ? this.configuration({...before,state:'disabled',tls:false}) : previous); await this.command('nginx',['-t']); await this.command('systemctl',['reload','nginx']); } catch { /* Keep the inspection state if recovery fails. */ }
      }
      Object.assign(site,before,{state:'needs_inspection'}); await this.save(sites);
      throw new Error('site_lifecycle_requires_inspection');
    }
  }
  private async writeConfig(destination: string,content: string) {
    const temporary = `${destination}.${randomUUID()}.tmp`;
    const handle = await open(temporary,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o644);
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary,destination);
  }
  files(input: unknown) {
    const siteId = (input as {siteId?:unknown} | null)?.siteId;
    if (typeof siteId !== 'string' || !/^site_[a-f0-9]{16}$/.test(siteId)) return Promise.reject(new Error('invalid_site'));
    if (this.filePending >= 32) return Promise.reject(new Error('files_busy'));
    this.filePending++;
    const operation = (this.fileQueues.get(siteId) ?? Promise.resolve()).catch(()=>{}).then(()=>this.performFiles(input));
    this.fileQueues.set(siteId,operation);
    return operation.finally(()=>{this.filePending--;if(this.fileQueues.get(siteId)===operation) this.fileQueues.delete(siteId);});
  }
  private async performFiles(input: unknown) {
    const body = input as {siteId?:unknown;operation?:unknown;path?:unknown;content?:unknown;kind?:unknown;expectedRevision?:unknown;destination?:unknown} | null;
    if (!body || typeof body.siteId !== 'string' || !['list','read','create','replace','rename','copy','mkdir','remove'].includes(body.operation as string)) throw new Error('invalid_file_operation');
    relativeParts(body.path,body.operation === 'list');
    if (['create','replace'].includes(body.operation as string) && (typeof body.content !== 'string' || body.content.length > Math.ceil(MAX_FILE_BYTES/3)*4)) throw new Error('invalid_content');
    if (['replace','rename','copy'].includes(body.operation as string) && (typeof body.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedRevision))) throw new Error('invalid_revision');
    if (body.operation === 'rename' || body.operation === 'copy') relativeParts(body.destination);
    const site = (await this.registry()).find(site => site.id === body.siteId && ['ready','disabled'].includes(site.state));
    if (!site || !site.uid || !site.gid) throw new Error('site_not_ready');
    const passwd = (await this.command('getent',['passwd',site.user])).trim().split(':');
    if (passwd[0] !== site.user || Number(passwd[2]) !== site.uid || Number(passwd[3]) !== site.gid || passwd[5] !== join(this.options.base,site.id) || passwd[6] !== '/usr/sbin/nologin') throw new Error('site_identity_changed');
    if(this.fileActive >= 4) throw new Error('files_busy');
    this.fileActive++;
    try {return await this.invokeWorker(site,{operation:body.operation,path:body.path,content:body.content,kind:body.kind,expectedRevision:body.expectedRevision,destination:body.destination});}
    finally{this.fileActive--;}
  }
  private async invokeWorker(site: Site,request:Record<string,unknown>) {
    if(this.options.worker) return this.options.worker(site,request);
    if (this.options.base !== '/home/devone-sites') throw new Error('invalid_worker_base');
    const launcher = join(dirname(fileURLToPath(import.meta.url)),'site-file-launcher.js');
    return new Promise<unknown>((resolve,reject) => {
      const child = execFile(process.execPath,[launcher],{timeout:15000,maxBuffer:MAX_FILE_BYTES*2,env:{PATH:'/usr/bin:/bin',DEVONE_SITE_ROOT:join(this.options.base,site.id,'public'),DEVONE_SITE_UID:String(site.uid),DEVONE_SITE_GID:String(site.gid),...(request.operation === 'purge' ? {DEVONE_SITE_PURGE:'1'} : {})}},(error,stdout) => {
        try { const result = JSON.parse(stdout); if (result.error && ['file_conflict','destination_exists','invalid_revision','invalid_path','invalid_file','file_too_large','invalid_content'].includes(result.error)) reject(new Error(result.error)); else if (error || result.error) reject(new Error('file_operation_failed')); else resolve(result); } catch { reject(new Error('file_operation_failed')); }
      });
      child.stdin?.on('error',()=>{}); child.stdin?.end(JSON.stringify(request));
    });
  }
}
