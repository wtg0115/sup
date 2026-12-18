using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Text.RegularExpressions;

// A console-to-ConPTY relay. It forwards stdin/stdout; no window input injection.
// The optional control accepts only /exit, never over a half-typed line, and an input lock around a switch.
class PtyConsole {
  [StructLayout(LayoutKind.Sequential)] struct Coord { public short X, Y; public Coord(short x, short y) { X=x; Y=y; } }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
    public int cb; public string reserved, desktop, title;
    public int x,y,xSize,ySize,xChars,yChars,fill,flags; public short show,reservedSize;
    public IntPtr reservedPtr,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup startup; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct Proc { public IntPtr process,thread; public uint pid,tid; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,IntPtr attr,int size);
  [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(Coord size,IntPtr input,IntPtr output,uint flags,out IntPtr pc);
  [DllImport("kernel32.dll")] static extern int ResizePseudoConsole(IntPtr pc,Coord size);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr pc);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attr,IntPtr value,IntPtr size,IntPtr old,IntPtr ret);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx startup,out Proc p);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadFile(IntPtr handle,byte[] buffer,int count,out int read,IntPtr overlap);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr handle,byte[] buffer,int count,out int written,IntPtr overlap);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr handle,out uint mode);
  [DllImport("kernel32.dll")] static extern bool SetConsoleMode(IntPtr handle,uint mode);
  [DllImport("kernel32.dll")] static extern uint GetConsoleCP();
  [DllImport("kernel32.dll")] static extern uint GetConsoleOutputCP();
  [DllImport("kernel32.dll")] static extern bool SetConsoleCP(uint codepage);
  [DllImport("kernel32.dll")] static extern bool SetConsoleOutputCP(uint codepage);
  [DllImport("kernel32.dll")] static extern bool GetNumberOfConsoleInputEvents(IntPtr handle,out uint count);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool PeekConsoleInputW(IntPtr handle,IntPtr records,uint length,out uint read);
  [DllImport("kernel32.dll")] static extern bool FlushConsoleInputBuffer(IntPtr handle);
  [DllImport("user32.dll",SetLastError=true)] static extern bool LockWorkStation();
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint SetThreadExecutionState(uint flags);
  static bool pcBlocked=false;static long pcValidUntil=0;static readonly long[] pcDropped=new long[9];
  static readonly object inputLock = new object();
  static readonly JavaScriptSerializer json = new JavaScriptSerializer();
  // lastKey: the last keyboard or unknown input. lastEnter: the last plain Enter. Equal means nothing was typed after
  // that Enter; whether it submitted a prompt is the runtime's call (it matches the hook).
  static long inputEpoch=0, lastOutput=0, pendingSince=0, disarmAt=0, lastInput=0, lastBigOutput=0, lastKey=0, lastEnter=0; static bool exitRequested=false; static string raw="", protocol="", disarmKind=null, disarmShape=null;
  // Console input already queued when the relay starts was typed before the CLI existed (10-19 233446: a key 0.18 s
  // after spawn disarmed the run). It is dropped, never forwarded: a leftover character plus a later /exit would submit.
  static readonly Dictionary<string,long> discarded=new Dictionary<string,long>{{"key_down",0},{"key_up",0},{"mouse",0},{"focus",0},{"other",0}};
  // A read this large that no input or resize caused: a new dialog or turn, not the after-response UI.
  // 10-19 Claude Code 2.1.281: after-response frames 38-135 bytes (12 runs), dialogs 1081-2143, a woken turn 371.
  // Scrolling, clicks and resizes repaint on their own, so output within 1 s of any input or resize is not counted.
  const int BIG_OUTPUT=256; const long INPUT_ECHO_MS=1000;
  // Input kinds are counted without content. Only keyboard and unknown input disarm the one-shot /exit.
  const int KEYBOARD=0, MOUSE_MOVE=1, MOUSE_CLICK=2, WHEEL=3, FOCUS=4, TERMINAL_REPLY=5, KEY_UP_OR_MODIFIER=6, UNKNOWN=7;
  static readonly string[] kindNames={"keyboard","mouse_move","mouse_click","wheel","focus","terminal_reply","key_up_or_modifier","unknown","remote"};
  static readonly long[] kindCounts=new long[9];
  // 10-21: a switch is one piece no input may enter — lock, check again, /exit+Enter, next CLI ready, unlock. While
  // locked, keys, mouse and paste never reach the CLI and never count as typing (the request's key count stays valid);
  // they are counted by kind only. Terminal replies and focus reports still pass: the CLI asked for those.
  // The runtime asks by lock.json { id, nonce, until } and releases with { id, nonce, release: true }; a lock also ends at
  // `until` on its own. launch.json may start the relay locked (lock_id, lock_until) — the next CLI before it is ready.
  static bool locked=false; static string lockId=null, lastLockId=null, lockEnd=null; static long lockedAt=0, lockUntil=0;
  static string exitLockId=null; static bool confirmSent=false, controlFault=false;
  static readonly Dictionary<string,HashSet<string>> processedIds=new Dictionary<string,HashSet<string>>();
  static bool TakeRequest(string kind,string id) {
    if(id==null)return false;
    HashSet<string> ids;if(!processedIds.TryGetValue(kind,out ids)){ids=new HashSet<string>();processedIds.Add(kind,ids);}
    return ids.Count<65536&&ids.Add(id);
  }
  static bool LiveLock(string id) { return locked&&lockId==id&&Now()<lockUntil; }
  delegate bool ChunkWriter(byte[] bytes,out int written);
  // A positive count is committed even when the OS reports failure. Never resend that prefix.
  // Synchronous WriteFile cannot be preempted; the budget is checked when it returns.
  static bool WritePlan(byte[] data,ChunkWriter write,Func<bool> valid,out int committed) {
    committed=0;var elapsed=System.Diagnostics.Stopwatch.StartNew();
    while(committed<data.Length) {
      if(controlFault||!valid()||elapsed.ElapsedMilliseconds>=1000){if(committed>0)controlFault=true;return false;}
      byte[] rest=new byte[data.Length-committed];Array.Copy(data,committed,rest,0,rest.Length);
      int n;bool ok=write(rest,out n);
      if(n<0||n>rest.Length){controlFault=true;return false;}
      committed+=n;
      if(!ok||n==0||elapsed.ElapsedMilliseconds>=1000){controlFault=true;return false;}
    }
    return true;
  }
  static bool ControlWrite(IntPtr handle,byte[] data,Func<bool> valid,out int committed) {
    return WritePlan(data,delegate(byte[] bytes,out int n){return WriteFile(handle,bytes,bytes.Length,out n,IntPtr.Zero);},valid,out committed);
  }
  static readonly long[] lockDropped=new long[9];
  static readonly StringBuilder passThrough=new StringBuilder();
  static void StartLock(string id,long until) { TakeRequest("lock",id); locked=true; lockId=id; lastLockId=id; lockedAt=Now(); lockUntil=until; lockEnd=null; Array.Clear(lockDropped,0,lockDropped.Length); passThrough.Clear(); }
  static void EndLock(string why) {
    locked=false; lockEnd=why; passThrough.Clear();
    // A sequence half in when the lock ends: its start was dropped, so its rest must not reach the CLI either.
    if(Pending()) { lockDropped[UNKNOWN]++; raw=""; protocol=""; pendingSince=0; }
  }
  static Dictionary<string,long> LockDropped() { var d=new Dictionary<string,long>(); for(int i=0;i<kindNames.Length;i++) if(lockDropped[i]>0) d[kindNames[i]]=lockDropped[i]; return d; }
  // Latin-1 keeps one char per byte: legacy mouse coordinates are raw bytes above 0x7f.
  static readonly Encoding latin1=Encoding.GetEncoding(28591);
  // win32-input-mode (?9001h): Vk;Sc;Uc;Kd;Cs;Rc_ . Empty fields are 0.
  static readonly Regex win32Key=new Regex(@"^\x1b\[(\d*);(\d*);(\d*);(\d*);(\d*);(\d*)_");
  static readonly Regex win32Prefix=new Regex(@"^\x1b(?:\[[\d;]*)?$");
  static readonly Regex sgrMouse=new Regex(@"^\x1b\[<(\d+);\d+;\d+[Mm]");
  static readonly Regex legacyMouse=new Regex(@"^\x1b\[M([\x20-\xff])[\x20-\xff][\x20-\xff]");
  static readonly Regex focusReport=new Regex(@"^\x1b\[[IO]");
  // Replies to queries the CLI sent: cursor position, device attributes, status, kitty keyboard flags,
  // mode report, theme change (?997;Nn), colors (OSC 4/10/11/12) and any DCS string such as XTVERSION.
  static readonly Regex terminalReply=new Regex(@"^\x1b(?:\[(?:\??\d+(?:;\d+)*R|[?>]?\d+(?:;\d+)*c|\d+n|\?\d+(?:;\d+)*n|\?\d+u|\??\d+;\d+\$y)|\](?:4;\d+|10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)");
  static readonly Regex csi=new Regex(@"^\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]");
  static readonly Regex incomplete=new Regex(@"^\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*|\[M[\x20-\xff]{0,2}|O|\][^\x07\x1b]*\x1b?|P[^\x1b]*\x1b?)?$");
  static long Now() { return (DateTime.UtcNow.Ticks-621355968000000000L)/10000; }
  static string Quote(string s) {
    var b=new StringBuilder("\""); int slashes=0;
    foreach(char c in s) { if(c=='\\') { slashes++; continue; }
      b.Append('\\',c=='"'?slashes*2+1:slashes); b.Append(c); slashes=0;
    }
    return b.Append('\\',slashes*2).Append('"').ToString();
  }
  static void Check(bool ok) { if(!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
  static Dictionary<string,object> Read(string path) { return json.Deserialize<Dictionary<string,object>>(File.ReadAllText(path,Encoding.UTF8)); }
  static void Save(string path,object value) {
    string tmp=path+".tmp"; File.WriteAllText(tmp,json.Serialize(value),new UTF8Encoding(false));
    if(File.Exists(path)) File.Replace(tmp,path,null); else File.Move(tmp,path);
  }
  // shape describes a disarming input without its content: enter, char, text:N, backspace, tab, esc, control, csi:<final>, vk:<code>, unknown:N.
  static bool ManagerAlive(Dictionary<string,object> config) {
    if(config==null||!config.ContainsKey("manager_pid"))return true;
    try{using(var owner=System.Diagnostics.Process.GetProcessById(Convert.ToInt32(config["manager_pid"])))return !owner.HasExited;}catch{return false;}
  }
  static Dictionary<string,object> RemoteState(Dictionary<string,object> config,bool online) {
    try {if(config==null||!ManagerAlive(config))return null;var r=Read((string)config["state_file"]);long now=Now();
      if(!(r["valid"] is bool)||(bool)r["valid"]!=true||Convert.ToInt64(r["expires"])<=now)return null;
      if(online&&(!(r["online"] is bool)||(bool)r["online"]!=true||Convert.ToInt64(r["online_until"])<=now))return null;
      return r;
    }catch{return null;}
  }
  static string ReadMemoryLine(Stream stream) {
    var bytes=new List<byte>();int b;while((b=stream.ReadByte())>=0&&b!=10){if(bytes.Count>=65536)throw new Exception("IPC size");bytes.Add((byte)b);}return new UTF8Encoding(false,true).GetString(bytes.ToArray());
  }
  static void UpdatePcBlock(Dictionary<string,object> config){
    if(config==null)return;bool next=pcBlocked;
    if(!ManagerAlive(config))next=false;
    else try{var a=Read((string)config["away_file"]);if(a["on"] is bool&&!(bool)a["on"])next=false;
      else if(a["on"] is bool&&(bool)a["on"]){var r=Read((string)config["state_file"]);if(r["valid"] is bool){if(!(bool)r["valid"])next=false;else if(r["expires"]!=null&&(r["expires"] is long||r["expires"] is int||r["expires"] is decimal||r["expires"] is double)&&Convert.ToInt64(r["expires"])>0&&r["hash"] is string&&Regex.IsMatch((string)r["hash"],"^[a-f0-9]{64}$")){pcValidUntil=Convert.ToInt64(r["expires"]);next=pcValidUntil>Now();}}}
    }catch{if(pcValidUntil>0&&Now()>=pcValidUntil)next=false;}
    if(next!=pcBlocked){if(Pending()){pcDropped[UNKNOWN]++;raw="";protocol="";pendingSince=0;}passThrough.Clear();pcBlocked=next;}
  }
  static Dictionary<string,long> PcDropped(){var d=new Dictionary<string,long>();for(int i=0;i<kindNames.Length;i++)if(pcDropped[i]>0)d[kindNames[i]]=pcDropped[i];return d;}
  class GuardAction{public bool pc_block,prevent_sleep,lock_request;}
  static bool Flag(Dictionary<string,object> d,string key){return d.ContainsKey(key)&&d[key] is bool&&(bool)d[key];}
  static GuardAction GuardPlan(Dictionary<string,object> d){bool valid=Flag(d,"valid"),away=Flag(d,"away");return new GuardAction{pc_block=valid&&away,prevent_sleep=valid,lock_request=valid&&away&&Flag(d,"blocked")&&!Flag(d,"attempted")};}
  static int GuardMain(string[] args){
    if(args.Length<6)return 125;string remote=args[1],awayFile=args[2],stateFile=args[3],outFile=args[4],stopFile=args.Length>6&&args[6]!="--test-desktop"?args[6]:null;
    bool fake=Array.IndexOf(args,"--test-desktop")>=0,preventing=false,attempted=false,away=false,lockRequested=false;uint flags=0x80000000;int locks=0,error=0;long expires=0;
    try{using(var owner=System.Diagnostics.Process.GetProcessById(Int32.Parse(args[5]))){
      while(!owner.HasExited){
        try{if(stopFile!=null&&File.Exists(stopFile)&&Flag(Read(stopFile),"stop"))break;}catch{}
        bool valid=false,blocked=false;try{var r=Read(remote);valid=Flag(r,"valid");if(valid){expires=Convert.ToInt64(r["expires"]);valid=expires>Now();}if(!valid)break;
          away=AwayNow(awayFile);var state=Read(stateFile);blocked=!Flag(state,"alive");
          if(!blocked&&state.ContainsKey("generation")){try{var bridge=Read(Path.Combine(Path.GetDirectoryName(stateFile),"child-"+Convert.ToInt32(state["generation"]),"pty","status.json"));blocked=Flag(bridge,"pc_input_blocked")&&Now()-DateTimeOffset.Parse((string)bridge["heartbeat_at"]).ToUnixTimeMilliseconds()<1000;}catch{}}
        }catch{if(expires>0&&Now()>=expires)break;Thread.Sleep(100);continue;}
        var plan=GuardPlan(new Dictionary<string,object>{{"valid",valid},{"away",away},{"blocked",blocked},{"attempted",attempted}});
        if(plan.prevent_sleep&&!preventing){flags=0x80000001;preventing=(fake?flags:SetThreadExecutionState(flags))!=0;}
        if(!away)attempted=false;
        if(plan.lock_request){attempted=true;locks++;lockRequested=fake||LockWorkStation();error=lockRequested?0:Marshal.GetLastWin32Error();}
        try{Save(outFile,new {preventing_sleep=preventing,execution_flags=flags,lock_requested=lockRequested,lock_requests=locks,lock_error=error,away,simulation=fake,at=DateTime.UtcNow.ToString("o")});}catch{}
        Thread.Sleep(100);
      }
    }}catch{}finally{flags=0x80000000;if(!fake)SetThreadExecutionState(flags);preventing=false;try{Save(outFile,new {preventing_sleep=false,execution_flags=flags,lock_requested=lockRequested,lock_requests=locks,lock_error=error,away,simulation=fake,at=DateTime.UtcNow.ToString("o")});}catch{}}
    return 0;
  }
  static void Note(int kind,string shape) {
    if(pcBlocked&&kind!=FOCUS&&kind!=TERMINAL_REPLY){pcDropped[kind]++;return;}
    if(locked && kind!=FOCUS && kind!=TERMINAL_REPLY) { lockDropped[kind]++; return; }
    kindCounts[kind]++; Interlocked.Exchange(ref lastInput,Now());
    if(kind!=KEYBOARD && kind!=UNKNOWN) return;
    if(inputEpoch==0) { disarmKind=kindNames[kind]; disarmAt=Now(); disarmShape=shape; }
    inputEpoch++; lastKey=Now(); if(shape=="enter") lastEnter=lastKey;
  }
  static void Note(int kind) { Note(kind,null); }
  static string TextShape(string text) {
    if(text=="\r") return "enter"; if(text=="\x7f"||text=="\b") return "backspace"; if(text=="\t") return "tab";
    int chars=Encoding.UTF8.GetCharCount(latin1.GetBytes(text));
    if(chars==1) return text[0]<32 ? "control" : "char";
    return "text:"+chars;
  }
  static string CharShape(int uc,int vk,int mods) {
    // Shift/Ctrl/Alt+Enter inserts a line or does something else; only a plain Enter can submit.
    if(uc==13) return (mods&0x1F)!=0 ? "enter-mod" : "enter"; if(uc==8) return "backspace"; if(uc==9) return "tab"; if(uc==27) return "esc";
    if(uc==0) return "vk:"+vk; return uc<32 ? "control" : "char";
  }
  static void Take(int kind,int length) { Take(kind,length,null); }
  static void Take(int kind,int length,string shape) {
    // Locked: what passes is re-sent as plain VT (it may have come wrapped in win32 records).
    if((locked||pcBlocked) && (kind==FOCUS || kind==TERMINAL_REPLY)) passThrough.Append(protocol,0,length);
    Note(kind,shape); protocol=protocol.Substring(length);
  }
  static void DiscardQueued(IntPtr stdin) {
    uint count; if(!GetNumberOfConsoleInputEvents(stdin,out count) || count==0) return;
    // INPUT_RECORD is 20 bytes: EventType (WORD) at 0, KEY_EVENT_RECORD.bKeyDown (BOOL) at 4.
    IntPtr buffer=Marshal.AllocHGlobal((int)count*20);
    try {
      uint read; if(PeekConsoleInputW(stdin,buffer,count,out read)) for(int i=0;i<read;i++) {
        int type=Marshal.ReadInt16(buffer,i*20);
        string name=type==1 ? (Marshal.ReadInt32(buffer,i*20+4)!=0 ? "key_down" : "key_up") : type==2 ? "mouse" : type==16 ? "focus" : "other";
        discarded[name]++;
      }
    } finally { Marshal.FreeHGlobal(buffer); }
    FlushConsoleInputBuffer(stdin);
  }
  static int MouseKind(int b) { return (b&64)!=0 && (b&128)==0 ? WHEEL : (b&32)!=0 ? MOUSE_MOVE : MOUSE_CLICK; }
  static int Field(Match m,int i) { int v; return int.TryParse(m.Groups[i].Value,out v) ? v : 0; }
  static bool ModifierOnly(int vk) {
    // Shift, Ctrl, Alt, Windows, Caps/Num/Scroll lock, and the Korean IME toggles (Hangul, Hanja).
    return vk==16||vk==17||vk==18||vk==20||vk==21||vk==25||vk==91||vk==92||vk==144||vk==145||(vk>=160&&vk<=165);
  }
  static bool Pending() { return raw.Length>0 || protocol.Length>0; }
  // Stage 1. With ?9001h the console sends keys as win32 records. A real key has a virtual-key code;
  // VT the console could not map to a key (a mouse report, measured 10-19) arrives as Vk=0 characters.
  // Those are unwrapped back into the VT stream so stage 2 sees the original sequence.
  static void Unwrap() {
    while(raw.Length>0) {
      if(raw[0]!='\x1b') { int next=raw.IndexOf('\x1b'); if(next<0) next=raw.Length; protocol+=raw.Substring(0,next); raw=raw.Substring(next); continue; }
      Match m=win32Key.Match(raw);
      if(m.Success) {
        int vk=Field(m,1), uc=Field(m,3), down=Field(m,4), mods=Field(m,5); raw=raw.Substring(m.Length);
        if(vk==0 && uc!=0) { if(down==1) protocol+=(char)uc; continue; }
        // A key press with text or a non-modifier key is typing. Releases and lone modifiers are not.
        if(down==1 && (uc!=0 || !ModifierOnly(vk))) Note(KEYBOARD,CharShape(uc,vk,mods)); else Note(KEY_UP_OR_MODIFIER); continue;
      }
      if(win32Prefix.IsMatch(raw) && raw.Length<64) return;
      protocol+=raw[0]; raw=raw.Substring(1);
    }
  }
  // Stage 2. Plain VT input.
  static void Classify() {
    while(protocol.Length>0) {
      if(protocol[0]!='\x1b') { int next=protocol.IndexOf('\x1b'); if(next<0) next=protocol.Length; Take(KEYBOARD,next,TextShape(protocol.Substring(0,next))); continue; }
      Match m=sgrMouse.Match(protocol);
      if(m.Success) { Take(MouseKind(Field(m,1)),m.Length); continue; }
      m=legacyMouse.Match(protocol);
      if(m.Success) { Take(MouseKind(m.Groups[1].Value[0]-32),m.Length); continue; }
      m=focusReport.Match(protocol);
      if(m.Success) { Take(FOCUS,m.Length); continue; }
      m=terminalReply.Match(protocol);
      if(m.Success) { Take(TERMINAL_REPLY,m.Length); continue; }
      if(incomplete.IsMatch(protocol) && protocol.Length<256) return;
      m=csi.Match(protocol);
      // Arrows, function keys, bracketed paste markers; otherwise Esc or Alt+key.
      if(m.Success) { Take(KEYBOARD,m.Length,"csi:"+m.Value[m.Length-1]); continue; }
      if(protocol.Length>=256) Take(UNKNOWN,protocol.Length,"unknown:"+protocol.Length); else Take(KEYBOARD,1,"esc");
    }
  }
  static void Track(byte[] bytes,int count) {
    raw+=latin1.GetString(bytes,0,count); Unwrap(); Classify();
    if(!Pending()) pendingSince=0; else if(pendingSince==0) pendingSince=Now();
  }
  // A lone Esc key looks like the start of a sequence. Nothing followed it in time, so it was a key.
  static void FlushPending() {
    if(!Pending() || pendingSince==0 || Now()-pendingSince<150) return;
    if(raw+protocol=="\x1b") Note(KEYBOARD,"esc"); else Note(UNKNOWN,"unknown:"+(raw.Length+protocol.Length)); raw=""; protocol=""; pendingSince=0;
  }
  static Dictionary<string,long> KindCounts() { var d=new Dictionary<string,long>(); for(int i=0;i<kindNames.Length;i++) d[kindNames[i]]=kindCounts[i]; return d; }
  static Coord Size() { try { return new Coord((short)Math.Max(40,Console.WindowWidth),(short)Math.Max(12,Console.WindowHeight)); } catch { return new Coord(120,32); } }
  static bool AwayNow(string file) { try { var r=Read(file); return r.ContainsKey("on") && r["on"] is bool && (bool)r["on"]; } catch { return false; } }
  static bool PermissionHookSeen(string file) {
    try { if(!File.Exists(file)) return false; foreach(string line in File.ReadLines(file)) {
      if(String.IsNullOrWhiteSpace(line)) continue;
      var r=json.Deserialize<Dictionary<string,object>>(line);
      if(r.ContainsKey("event") && (string)r["event"]=="PermissionRequest") return true;
    } return false; } catch { return true; } // Unknown audit state never sends a key.
  }
  static int Main(string[] args) {
    if(args.Length>0&&args[0]=="--remote-guard-plan"){var input=json.Deserialize<object[]>(Console.In.ReadToEnd());var output=new List<GuardAction>();foreach(object item in input)output.Add(GuardPlan((Dictionary<string,object>)item));Console.WriteLine(json.Serialize(output));return 0;}
    if(args.Length>0&&args[0]=="--remote-guard")return GuardMain(args);
    IntPtr pc=IntPtr.Zero,ir=IntPtr.Zero,iw=IntPtr.Zero,or=IntPtr.Zero,ow=IntPtr.Zero,attrs=IntPtr.Zero;
    IntPtr stdin=GetStdHandle(-10),stdout=GetStdHandle(-11); uint im=0,om=0;
    bool hasIn=GetConsoleMode(stdin,out im),hasOut=GetConsoleMode(stdout,out om); Proc p=new Proc();
    uint inputCP=GetConsoleCP(),outputCP=GetConsoleOutputCP();
    Thread outputThread=null; NamedPipeServerStream remotePipe=null; bool remoteClosing=false;string lastRemotePasteId=null;long lastRemotePasteEpoch=0;
    try {
      if(args.Length!=1) throw new Exception("Expected launch configuration");
      var cfg=Read(Path.GetFullPath(args[0])); string dir=Path.GetDirectoryName(Path.GetFullPath(args[0]));
      string nonce=(string)cfg["nonce"], exe=Path.GetFullPath((string)cfg["executable"]), cwd=Path.GetFullPath((string)cfg["cwd"]);
      var remoteConfig=cfg.ContainsKey("remote_control")?cfg["remote_control"] as Dictionary<string,object>:null;
      var denyConfig=cfg.ContainsKey("away_deny") ? cfg["away_deny"] as Dictionary<string,object> : null;
      var control=(Dictionary<string,object>)cfg["control"];
      string exitText=(string)control["exit_text"], psText=(string)control["ps_text"];
      int enterDelay=Convert.ToInt32(control["enter_delay_ms"]); byte enterKey=Convert.ToByte(control["enter_key"]);
      byte clearHome=Convert.ToByte(control["clear_home"]), clearErase=Convert.ToByte(control["clear_erase"]);
      if(!Regex.IsMatch(exitText,"^/[a-z]{1,15}$") || !Regex.IsMatch(psText,"^/[a-z]{1,15}$") || enterDelay<50 || enterDelay>1000
          || enterKey!=13 || clearHome!=5 || (clearErase!=8 && clearErase!=127)) throw new Exception("Invalid relay control data");
      var argv=(System.Collections.IEnumerable)cfg["args"]; var command=new StringBuilder(Quote(exe));
      foreach(object arg in argv) command.Append(" ").Append(Quote((string)arg));
      Check(CreatePipe(out ir,out iw,IntPtr.Zero,0)); Check(CreatePipe(out or,out ow,IntPtr.Zero,0));
      Coord size=Size(); int hr=CreatePseudoConsole(size,ir,ow,0,out pc); if(hr!=0) Marshal.ThrowExceptionForHR(hr);
      IntPtr bytes=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref bytes); attrs=Marshal.AllocHGlobal(bytes);
      Check(InitializeProcThreadAttributeList(attrs,1,0,ref bytes));
      Check(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x00020016),pc,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero));
      var si=new StartupEx(); si.startup.cb=Marshal.SizeOf(typeof(StartupEx)); si.attributes=attrs;
      // Explicit null standard handles prevent Windows duplicating a redirected parent's pipes.
      si.startup.flags=0x00000100;
      Check(CreateProcessW(exe,command,IntPtr.Zero,IntPtr.Zero,false,0x00080000,IntPtr.Zero,cwd,ref si,out p));
      CloseHandle(ir); ir=IntPtr.Zero; CloseHandle(ow); ow=IntPtr.Zero; CloseHandle(p.thread); p.thread=IntPtr.Zero;
      if(hasIn) SetConsoleMode(stdin,(im|0x0200)&~(uint)(0x0001|0x0002|0x0004));
      if(hasOut) SetConsoleMode(stdout,om|0x0004);
      if(hasIn) SetConsoleCP(65001); if(hasOut) SetConsoleOutputCP(65001);
      if(hasIn) DiscardQueued(stdin);
      if(cfg.ContainsKey("lock_id") && cfg.ContainsKey("lock_until")) { long until=Convert.ToInt64(cfg["lock_until"]); if(until>Now()) StartLock((string)cfg["lock_id"],until); }
      Console.CancelKeyPress+=(s,e)=> { e.Cancel=true; };
      lastOutput=Now();
      outputThread=new Thread(()=> {
        try { using(var order=new StreamWriter(new FileStream(Path.Combine(dir,"output-order.ndjson"),FileMode.CreateNew,FileAccess.Write,FileShare.ReadWrite),new UTF8Encoding(false)))
          using(var capture=new FileStream(Path.Combine(dir,"output.ansi"),FileMode.CreateNew,FileAccess.Write,FileShare.ReadWrite)) {
          byte[] buffer=new byte[8192]; int n,w;
          while(ReadFile(or,buffer,buffer.Length,out n,IntPtr.Zero)&&n>0) {
            long at=Now(); Interlocked.Exchange(ref lastOutput,at);
            if(n>=BIG_OUTPUT && at-Interlocked.Read(ref lastInput)>INPUT_ECHO_MS) Interlocked.Exchange(ref lastBigOutput,at);
            // Pair each visible chunk with the relay's key sequence under the same input lock. status.json can lag.
            lock(inputLock) {
              capture.Write(buffer,0,n); capture.Flush();
              Coord drawnSize=Size();
              order.WriteLine(json.Serialize(new { end=capture.Position, epoch=inputEpoch, rows=drawnSize.Y, cols=drawnSize.X })); order.Flush();
            }
            WriteFile(stdout,buffer,n,out w,IntPtr.Zero);
          }
        }} catch { }
      }); outputThread.IsBackground=true; outputThread.Start();
      if(remoteConfig!=null) {
        var remoteThread=new Thread(()=>{
          var pipeJson=new JavaScriptSerializer();var security=new PipeSecurity();security.SetAccessRuleProtection(true,false);security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,PipeAccessRights.FullControl,AccessControlType.Allow));
          while(!remoteClosing)try{
            using(var pipe=new NamedPipeServerStream((string)remoteConfig["pipe"],PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.None,65536,65536,security)){
              remotePipe=pipe;pipe.WaitForConnection();bool accepted=false;
              try{
                var q=pipeJson.Deserialize<Dictionary<string,object>>(ReadMemoryLine(pipe));
                lock(inputLock){
                  UpdatePcBlock(remoteConfig);var r=RemoteState(remoteConfig,true);long expires=Convert.ToInt64(q["expires_at"]);string type=q["type"] as string;
                  if((type=="remote-input"||type=="remote-submit")&&TakeRequest(type,q.ContainsKey("id")?q["id"] as string:null)&&!controlFault&&(string)q["nonce"]==nonce&&Convert.ToUInt32(q["pid"])==p.pid
                    &&pcBlocked&&r!=null&&(string)r["hash"]==(string)q["session_hash"]&&AwayNow((string)remoteConfig["away_file"])
                    &&q["normal_input"] is bool&&(bool)q["normal_input"]&&!q.ContainsKey("key")&&!q.ContainsKey("keys")&&!locked&&!Pending()&&!exitRequested
                    &&expires>=Now()&&expires<=Now()+1500&&Convert.ToInt64(q["expect_input_epoch"])==inputEpoch
                    &&Convert.ToInt64(q["expect_output_at"])==Interlocked.Read(ref lastOutput)
                    &&Convert.ToInt64(q["expect_output_bytes"])>0&&new FileInfo(Path.Combine(dir,"output.ansi")).Length==Convert.ToInt64(q["expect_output_bytes"])){
                    byte[] data=null;bool paste=type=="remote-input";string text=null;
                    if(paste&&q.ContainsKey("submit")&&q["submit"] is bool&&!(bool)q["submit"]){text=q["text"] as string;
                      if(text!=null&&!Regex.IsMatch(text,@"[\x00-\x08\x0b-\x1f\x7f]")&&new UTF8Encoding(false,true).GetByteCount(text)<=16384)data=Encoding.UTF8.GetBytes("\x1b[200~"+text+"\x1b[201~");
                    }else if(type=="remote-submit"&&!q.ContainsKey("text")&&!q.ContainsKey("submit")&&lastRemotePasteId!=null&&(string)q["paste_id"]==lastRemotePasteId&&inputEpoch==lastRemotePasteEpoch)data=new byte[]{13};
                    if(data!=null){lastRemotePasteId=null;int written;accepted=ControlWrite(iw,data,()=>!locked&&Now()<=expires,out written);
                      if(written>0){kindCounts[8]++;inputEpoch++;lastKey=Now();lastInput=lastKey;if(!paste)lastEnter=lastKey;if(disarmKind==null){disarmKind="remote";disarmAt=lastKey;disarmShape=paste?"text:"+text.Length:"enter";}}
                      if(accepted&&paste){lastRemotePasteId=(string)q["id"];lastRemotePasteEpoch=inputEpoch;}
                    }
                  }
                }
              }catch{}
              byte[] response=Encoding.UTF8.GetBytes(pipeJson.Serialize(new {accepted,reason=accepted?"remote-written":"refused",input_epoch=inputEpoch,paste_id=lastRemotePasteId})+"\n");pipe.Write(response,0,response.Length);pipe.Flush();
            }
          }catch{if(!remoteClosing)Thread.Sleep(20);}
        });remoteThread.IsBackground=true;remoteThread.Start();
      }
      var inputThread=new Thread(()=> {
        try { byte[] buffer=new byte[4096]; int n,w;
          while(ReadFile(stdin,buffer,buffer.Length,out n,IntPtr.Zero)&&n>0) lock(inputLock) {
            // The lock only changes under inputLock, so this whole read is either forwarded or filtered.
            UpdatePcBlock(remoteConfig);Track(buffer,n);
            if(!locked&&!pcBlocked) WriteFile(iw,buffer,n,out w,IntPtr.Zero);
            else if(passThrough.Length>0) { byte[] pass=latin1.GetBytes(passThrough.ToString()); passThrough.Clear(); WriteFile(iw,pass,pass.Length,out w,IntPtr.Zero); }
          }
        } catch { }
      }); inputThread.IsBackground=true; inputThread.Start();
      string request=Path.Combine(dir,"exit-request.json"), status=Path.Combine(dir,"status.json"), lockFile=Path.Combine(dir,"lock.json");
      // 10-21: inside the input lock only, the runtime may clear a half-written input line it has read off the screen (and
      // moved into the handoff): Ctrl+E (end of line), then Backspace n times. Each id once. Nothing else can be typed this way.
      string clearFile=Path.Combine(dir,"clear-request.json");
      // Fixed /ps only, under the runtime's confirmed input lock. Never accepts arbitrary command text.
      string psFile=Path.Combine(dir,"ps-request.json");
      // 10-25: after this relay typed /exit, a confirm dialog the runtime has read off the screen (Claude's "Background work is
      // running" with "1. Exit and stop tasks" marked, on a forced end) is answered with one Enter — only inside the lock that
      // sent /exit, and only after it. Each id once. Nothing else can be typed this way.
      string confirmFile=Path.Combine(dir,"confirm-request.json");
      string denyFile=Path.Combine(dir,"deny-request.json"); long deniedOutput=-1;
      string approveFile=Path.Combine(dir,"approve-request.json");var approvedWindows=new HashSet<string>();
      // 12-14 (12-01 225529): inside Codex code mode an approval's Esc closes the window but does not end the turn, and the same
      // window comes back 2.6 s later. Right after a denial this relay wrote, one more fixed Esc may interrupt the turn: only within
      // DenyInterruptMs, with no key since the denial, at a fresh screen boundary past it, and once per denial.
      string interruptFile=Path.Combine(dir,"interrupt-request.json");long lastDenyAt=0,lastDenyEpoch=-1,lastDenyOutput=-1;const long DenyInterruptMs=3000;
      while(WaitForSingleObject(p.process,100)==258) {
        Coord next=Size(); if(next.X!=size.X||next.Y!=size.Y) { Interlocked.Exchange(ref lastInput,Now()); ResizePseudoConsole(pc,next); size=next; }
        lock(inputLock) {
          UpdatePcBlock(remoteConfig);FlushPending();
          if(locked && Now()>=lockUntil) EndLock("expired");
          Dictionary<string,object> lk=null; try { if(File.Exists(lockFile)) lk=Read(lockFile); } catch { }
          if(lk!=null) try {
            string lid=lk.ContainsKey("id") ? lk["id"] as string : null; bool release=lk.ContainsKey("release") && lk["release"] is bool && (bool)lk["release"];
            if(lid!=null && lk.ContainsKey("nonce") && (string)lk["nonce"]==nonce) {
              if(release) { if(locked && lid==lockId) EndLock("released"); }
              else if(lid!=lastLockId && TakeRequest("lock",lid)) { long until=Convert.ToInt64(lk["until"]); if(until>Now() && until<=Now()+60000) StartLock(lid,until); }
            }
          } catch { }
          // Each request id is answered once; automatic switching re-arms per turn (10-20), so a later turn may ask again.
          // A request carries the key count its decision saw: any key since then refuses it. Only a CLI whose last
          // key was a plain Enter (or that never got a key) can take /exit, so a half-typed line is never submitted.
          Dictionary<string,object> r=null; try { if(File.Exists(request)) r=Read(request); } catch { }
          string id=r!=null && r.ContainsKey("id") ? r["id"] as string : null;
          if(TakeRequest("exit",id) && !exitRequested && !controlFault) {
            bool accepted=false; string reason="invalid-or-user-input";
            try {
              long expires=Convert.ToInt64(r["expires_at"]), expected=Convert.ToInt64(r["expect_input_epoch"]);
              // 10-21: the runtime read the input line off the screen and saw it empty (Backspace, a dialog answered with Enter,
              // a half-written line it cleared). Taken only under the input lock — no key can have come in since.
              bool seenEmpty=r.ContainsKey("line_seen_empty") && r["line_seen_empty"] is bool && (bool)r["line_seen_empty"];
              if((string)r["nonce"]==nonce && Convert.ToUInt32(r["pid"])==p.pid && (string)r["type"]=="normal-exit" && expected==inputEpoch
                  && (inputEpoch==0 || lastKey==lastEnter || (locked && seenEmpty)) && !Pending() && expires>=Now() && expires<=Now()+1500) {
                string commandLock=locked?lockId:null;
                Func<bool> valid=()=>Now()<=expires&&(commandLock==null?!locked:LiveLock(commandLock));
                byte[] message=Encoding.UTF8.GetBytes(exitText); int written;
                accepted=ControlWrite(iw,message,valid,out written);
                if(written>0)exitRequested=true;
                // TUI paste detection may swallow Enter when it shares the command's input batch.
                if(accepted) { Thread.Sleep(enterDelay); byte[] enter=new byte[]{enterKey}; accepted=ControlWrite(iw,enter,valid,out written);if(!accepted)controlFault=true; }
                if(accepted)exitLockId=commandLock; reason=accepted?"normal-exit-written":"write-failed";
              }
            } catch { reason="invalid-request"; }
            try { Save(Path.Combine(dir,"exit-receipt.json"),new { id, accepted, reason, pid=p.pid, at=DateTime.UtcNow.ToString("o") }); } catch { }
          }
            Dictionary<string,object> pr=null; try { if(File.Exists(psFile)) pr=Read(psFile); } catch { }
            string psi=pr!=null && pr.ContainsKey("id") ? pr["id"] as string : null;
            if(TakeRequest("ps",psi)) {
              bool accepted=false;
              try {
                long expires=Convert.ToInt64(pr["expires_at"]);
                if(!controlFault && (string)pr["nonce"]==nonce && Convert.ToUInt32(pr["pid"])==p.pid && locked && Now()<lockUntil
                    && (string)pr["lock_id"]==lockId && Convert.ToInt64(pr["expect_input_epoch"])==inputEpoch
                    && pr.ContainsKey("line_seen_empty") && pr["line_seen_empty"] is bool && (bool)pr["line_seen_empty"]
                    && !exitRequested && !Pending() && expires>=Now() && expires<=Now()+1500) {
                  byte[] message=Encoding.UTF8.GetBytes(psText); int written;
                  string commandLock=lockId;Func<bool> valid=()=>LiveLock(commandLock)&&Now()<=expires;
                  accepted=ControlWrite(iw,message,valid,out written);
                  if(accepted) { Thread.Sleep(enterDelay); byte[] enter=new byte[]{enterKey}; accepted=ControlWrite(iw,enter,valid,out written);if(!accepted)controlFault=true; }
                }
              } catch { }
              try { Save(Path.Combine(dir,"ps-receipt.json"),new { id=psi, accepted, at=DateTime.UtcNow.ToString("o") }); } catch { }
            }
          // A separate denial-only request. Fixed Esc byte; no arbitrary text/key field is consumed.
          Dictionary<string,object> dr=null; try { if(File.Exists(denyFile)) dr=Read(denyFile); } catch { }
          string did=dr!=null && dr.ContainsKey("id") ? dr["id"] as string : null;
          if(TakeRequest("deny",did)) {
            bool done=false; string why="refused";
            try {
              long expires=Convert.ToInt64(dr["expires_at"]),boundary=Convert.ToInt64(dr["expect_output_bytes"]);
              if(!controlFault && denyConfig!=null && (string)dr["type"]=="deny-approval" && (string)dr["nonce"]==nonce
                && Convert.ToUInt32(dr["pid"])==p.pid && !locked && !exitRequested && !Pending()
                && Convert.ToInt64(dr["expect_input_epoch"])==inputEpoch && expires>=Now() && expires<=Now()+1500
                && Convert.ToInt64(dr["expect_output_at"])==Interlocked.Read(ref lastOutput)
                && boundary>0 && boundary!=deniedOutput && new FileInfo(Path.Combine(dir,"output.ansi")).Length==boundary
                && RemoteState(remoteConfig,false)==null && AwayNow((string)denyConfig["away_file"]) && !PermissionHookSeen((string)denyConfig["hook_calls_file"])) {
                byte[] escape=new byte[]{27}; int written;
                done=ControlWrite(iw,escape,()=>!locked&&Now()<=expires,out written);
                if(written>0){deniedOutput=boundary;lastDenyAt=Now();lastDenyEpoch=inputEpoch;lastDenyOutput=boundary;} why=done?"esc-written":"write-failed";
              }
            } catch { why="invalid"; }
            try { Save(Path.Combine(dir,"deny-receipt.json"),new { id=did, accepted=done, reason=why, at=DateTime.UtcNow.ToString("o") }); } catch { }
          }
          Dictionary<string,object> ar=null;try{if(File.Exists(approveFile))ar=Read(approveFile);}catch{}
          string aid=ar!=null&&ar.ContainsKey("id")?ar["id"] as string:null;
          if(TakeRequest("approve",aid)){bool accepted=false;string reason="refused";
            try{
              var policy=Read(Path.Combine(dir,"approval-state.json"));var proof=Read(Path.Combine(dir,"phone-decision.json"));
              var active=RemoteState(remoteConfig,true);string choice=ar["choice"] as string,window=ar["window_id"] as string,profile=ar["profile"] as string;
              long now=Now(),expires=Convert.ToInt64(ar["expires_at"]),boundary=Convert.ToInt64(ar["expect_output_bytes"]);bool allow=choice=="once"||choice=="session";
              bool phone=proof["phone_decision"] is bool&&(bool)proof["phone_decision"],uv=proof.ContainsKey("step_up_done")&&proof["step_up_done"] is bool&&(bool)proof["step_up_done"];
              bool expired=now>=Convert.ToInt64(policy["expires_at"]);bool authorized=phone&&active!=null&&(string)active["hash"]==(string)ar["session_hash"]&&(!allow||!expired&&(!(bool)policy["step_up"]||uv));
              var validRemote=RemoteState(remoteConfig,false);
              if(!phone&&!allow&&choice=="deny")authorized=(string)ar["reason"]=="timeout"&&expired||(string)ar["reason"]=="revoked"&&(validRemote==null||(string)validRemote["hash"]!=(string)ar["session_hash"]);
              int selected=Convert.ToInt32(policy["selected"]),count=Convert.ToInt32(policy["count"]);bool choiceKnown=false;
              foreach(object item in (System.Collections.IEnumerable)policy["choices"]){var c=item as Dictionary<string,object>;if((string)c["id"]==choice&&((choice=="once"&&Convert.ToInt32(c["index"])==1)||(choice=="session"&&profile=="numbered-confirm"&&count==3&&Convert.ToInt32(c["index"])==2)||choice=="deny"))choiceKnown=true;}
              if(!controlFault&&remoteConfig!=null&&remoteConfig.ContainsKey("approval_verified")&&(bool)remoteConfig["approval_verified"]&&(string)remoteConfig["approval_profile"]==profile
                &&(profile=="command-confirm"&&count==2||profile=="numbered-confirm"&&count>=2&&count<=4)&&selected>=1&&selected<=count
                &&choiceKnown&&authorized&&!approvedWindows.Contains(window)&&!ar.ContainsKey("key")&&!ar.ContainsKey("keys")
                &&(string)ar["type"]=="remote-approval"&&(string)ar["nonce"]==nonce&&Convert.ToUInt32(ar["pid"])==p.pid
                &&(string)policy["id"]==window&&(string)proof["window_id"]==window&&(string)proof["decision_id"]==(string)ar["decision_id"]
                &&(string)proof["choice"]==choice&&(string)proof["screen_hash"]==(string)ar["screen_hash"]&&(string)proof["session_hash"]==(string)ar["session_hash"]
                &&Regex.IsMatch((string)ar["screen_hash"],"^[a-f0-9]{64}$")&&(string)policy["screen_hash"]==(string)ar["screen_hash"]&&(string)policy["session_hash"]==(string)ar["session_hash"]
                &&Convert.ToInt64(policy["generation"])==Convert.ToInt64(ar["generation"])&&Convert.ToUInt32(policy["pid"])==p.pid
                &&Convert.ToInt64(policy["input_epoch"])==inputEpoch&&Convert.ToInt64(ar["expect_input_epoch"])==inputEpoch
                &&Convert.ToInt64(policy["last_output_at"])==Interlocked.Read(ref lastOutput)&&Convert.ToInt64(ar["expect_output_at"])==Interlocked.Read(ref lastOutput)
                &&Convert.ToInt64(policy["outputBytes"])==boundary&&boundary>0&&new FileInfo(Path.Combine(dir,"output.ansi")).Length==boundary
                &&Convert.ToInt64(policy["expires_at"])==Convert.ToInt64(ar["window_expires_at"])&&expires>=now&&expires<=now+1500
                &&AwayNow((string)remoteConfig["away_file"])&&!locked&&!Pending()&&!exitRequested){
                byte[] keys;if(choice=="deny")keys=new byte[]{27};else if(profile=="command-confirm")keys=new byte[]{(byte)'y'};
                else{int target=choice=="session"?2:1;var text=new StringBuilder();for(int k=0;k<Math.Abs(target-selected);k++)text.Append(target>selected?"\x1b[B":"\x1b[A");text.Append('\r');keys=Encoding.ASCII.GetBytes(text.ToString());}
                int written;accepted=ControlWrite(iw,keys,()=>!locked&&Now()<=expires,out written);if(!accepted)reason="write-uncertain";
                if(written>0){approvedWindows.Add(window);deniedOutput=boundary;kindCounts[8]++;inputEpoch++;lastKey=Now();lastInput=lastKey;if(accepted)reason=choice=="deny"?"remote-denied":"remote-approved";
                  if(choice=="deny"){lastDenyAt=Now();lastDenyEpoch=inputEpoch;lastDenyOutput=boundary;}}
              }
            }catch{reason="invalid";}
            try{Save(Path.Combine(dir,"approve-receipt.json"),new {id=aid,accepted,reason,at=DateTime.UtcNow.ToString("o")});}catch{}
          }
          Dictionary<string,object> irq=null;try{if(File.Exists(interruptFile))irq=Read(interruptFile);}catch{}
          string iid=irq!=null&&irq.ContainsKey("id")?irq["id"] as string:null;
          if(TakeRequest("interrupt",iid)){bool done=false;string why="refused";
            try{
              long expires=Convert.ToInt64(irq["expires_at"]),boundary=Convert.ToInt64(irq["expect_output_bytes"]),now=Now();
              if(!controlFault&&(string)irq["type"]=="interrupt-after-deny"&&(string)irq["nonce"]==nonce&&Convert.ToUInt32(irq["pid"])==p.pid
                &&!irq.ContainsKey("key")&&!irq.ContainsKey("keys")&&!irq.ContainsKey("text")
                &&lastDenyAt>0&&now-lastDenyAt<=DenyInterruptMs&&lastDenyEpoch==inputEpoch&&Convert.ToInt64(irq["expect_input_epoch"])==inputEpoch
                &&boundary>lastDenyOutput&&new FileInfo(Path.Combine(dir,"output.ansi")).Length==boundary
                &&!locked&&!exitRequested&&!Pending()&&expires>=now&&expires<=now+1500){
                byte[] escape=new byte[]{27};int written;
                done=ControlWrite(iw,escape,()=>!locked&&Now()<=expires,out written);
                if(written>0){lastDenyAt=0;kindCounts[8]++;inputEpoch++;lastKey=Now();lastInput=lastKey;}why=done?"interrupt-written":"write-failed";
              }
            }catch{why="invalid";}
            try{Save(Path.Combine(dir,"interrupt-receipt.json"),new {id=iid,accepted=done,reason=why,at=DateTime.UtcNow.ToString("o")});}catch{}
          }
            Dictionary<string,object> cr=null; try { if(File.Exists(clearFile)) cr=Read(clearFile); } catch { }
          string cid=cr!=null && cr.ContainsKey("id") ? cr["id"] as string : null;
          if(TakeRequest("clear",cid)) {
            bool done=false; string why="refused";long echoUntil=0;
            try {
              int count=Convert.ToInt32(cr["backspaces"]);
              if(!controlFault && (string)cr["nonce"]==nonce && LiveLock(lockId) && cr.ContainsKey("lock_id") && (string)cr["lock_id"]==lockId && count>0 && count<=4096 && !Pending()) {
                byte[] keys=new byte[count+1]; keys[0]=clearHome; for(int k=1;k<=count;k++) keys[k]=clearErase; int written;
                string clearLock=lockId;lastInput=Now();done=ControlWrite(iw,keys,()=>LiveLock(clearLock),out written); why=done?"written":"write-failed";
                if(written>0)echoUntil=lastInput+INPUT_ECHO_MS;
              }
            } catch { why="invalid"; }
            try { Save(Path.Combine(dir,"clear-receipt.json"),new { id=cid, accepted=done, reason=why, echo_until=echoUntil, at=DateTime.UtcNow.ToString("o") }); } catch { }
          }
          Dictionary<string,object> fr=null; try { if(File.Exists(confirmFile)) fr=Read(confirmFile); } catch { }
          string fid=fr!=null && fr.ContainsKey("id") ? fr["id"] as string : null;
          if(TakeRequest("confirm",fid)) {
            bool done=false; string why="refused";
            try {
              var policy=Read(Path.Combine(dir,"confirm-state.json"));
              long expires=Convert.ToInt64(fr["expires_at"]),boundary=Convert.ToInt64(fr["expect_output_bytes"]);
              bool bound=true;
              foreach(string key in new[]{"id","nonce","lock_id","type","screen_hash"})if((string)fr[key]!=(string)policy[key])bound=false;
              foreach(string key in new[]{"pid","expect_input_epoch","expect_output_at","expect_output_bytes","expires_at"})if(Convert.ToInt64(fr[key])!=Convert.ToInt64(policy[key]))bound=false;
              if(bound && (string)fr["type"]=="background-exit" && !fr.ContainsKey("key") && !fr.ContainsKey("keys")
                && Regex.IsMatch((string)fr["screen_hash"],"^[a-f0-9]{64}$") && Convert.ToUInt32(fr["pid"])==p.pid
                && !controlFault && !confirmSent && (string)fr["nonce"]==nonce && LiveLock(exitLockId) && exitRequested && (string)fr["lock_id"]==lockId && !Pending()
                && expires>=Now() && expires<=Now()+1500 && Convert.ToInt64(fr["expect_input_epoch"])==inputEpoch
                && Convert.ToInt64(fr["expect_output_at"])==Interlocked.Read(ref lastOutput)
                && boundary>0 && new FileInfo(Path.Combine(dir,"output.ansi")).Length==boundary) {
                byte[] enter=new byte[]{enterKey}; int written; done=ControlWrite(iw,enter,()=>LiveLock(exitLockId)&&Now()<=expires,out written);if(written>0)confirmSent=true; why=done?"written":"write-failed";
              }
            } catch { why="invalid"; }
            try { Save(Path.Combine(dir,"confirm-receipt.json"),new { id=fid, accepted=done, reason=why, at=DateTime.UtcNow.ToString("o") }); } catch { }
          }
          try { Save(status,new { alive=true, pid=p.pid, cols=size.X, rows=size.Y, heartbeat_at=DateTime.UtcNow.ToString("o"), input_epoch=inputEpoch, input_kinds=KindCounts(), pc_input_blocked=pcBlocked, pc_input_dropped=PcDropped(), disarm_kind=disarmKind, disarm_at=disarmAt, disarm_shape=disarmShape, discarded_at_start=discarded, protocol_pending=Pending(), last_output_at=Interlocked.Read(ref lastOutput), last_big_output_at=Interlocked.Read(ref lastBigOutput), last_key_at=lastKey, last_enter_at=lastEnter, exit_requested=exitRequested, locked, lock_id=lastLockId, locked_at=lockedAt, lock_until=lockUntil, lock_end=lockEnd, lock_dropped=LockDropped() }); } catch { }
        }
      }
      uint code; Check(GetExitCodeProcess(p.process,out code));
      Save(status,new { alive=false, pid=p.pid, heartbeat_at=DateTime.UtcNow.ToString("o"), input_epoch=inputEpoch, input_kinds=KindCounts(), pc_input_blocked=pcBlocked, pc_input_dropped=PcDropped(), disarm_kind=disarmKind, disarm_at=disarmAt, disarm_shape=disarmShape, discarded_at_start=discarded, last_key_at=lastKey, last_enter_at=lastEnter, exit_requested=exitRequested, locked, lock_id=lastLockId, locked_at=lockedAt, lock_end=lockEnd, lock_dropped=LockDropped(), exit_code=code });
      ClosePseudoConsole(pc); pc=IntPtr.Zero; if(outputThread!=null) outputThread.Join(2000);
      return unchecked((int)code);
    } catch(Exception e) { Console.Error.WriteLine("[PTY] "+e.Message); return 125; }
    finally {
      remoteClosing=true;if(remotePipe!=null)try{remotePipe.Dispose();}catch{}
      if(hasIn) SetConsoleMode(stdin,im); if(hasOut) SetConsoleMode(stdout,om);
      if(inputCP!=0) SetConsoleCP(inputCP); if(outputCP!=0) SetConsoleOutputCP(outputCP);
      if(attrs!=IntPtr.Zero) { DeleteProcThreadAttributeList(attrs); Marshal.FreeHGlobal(attrs); }
      foreach(IntPtr h in new[]{ir,iw,or,ow,p.process,p.thread}) if(h!=IntPtr.Zero) CloseHandle(h);
      // Do not close a live child's pseudoconsole on an observer error: that would kill it.
    }
  }
}
