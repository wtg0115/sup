using System;
using System.IO;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Windows.Media;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Threading;
using System.Runtime.InteropServices;

public sealed class SupervisorOverlay : Application {
  // 보관: AI가 셋 이상일 때 아래 편집기와 PRESETS_FOR_THREE_AIS 배선을 함께 복원한다.
  const string RetiredPresetPanel = @"
      <TextBlock Text='실행 순서 · 다섯 칸' Foreground='#AABCD0'/><ComboBox x:Name='Presets' Margin='0,7,0,14' Padding='7'/>
      <TextBlock Text='이름'/><TextBox x:Name='PresetName'/><TextBlock Text='AI 순서 · 쉼표로 구분'/><TextBox x:Name='Order'/>
      <TextBlock Text='claude-code, codex' Foreground='#AABCD0'/><StackPanel Orientation='Horizontal'><Button x:Name='Save' Content='프리셋 저장'/><Button x:Name='Reload' Content='다시 읽기'/></StackPanel>
      <TextBlock Text='저장한 순서는 다음 실행부터 적용돼.' Foreground='#AABCD0' TextWrapping='Wrap' Margin='0,3,0,18'/>";
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint modifiers, uint key);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
  [StructLayout(LayoutKind.Sequential)] struct FlashInfo { public uint size; public IntPtr hwnd; public uint flags, count, timeout; }
  [DllImport("user32.dll")] static extern bool FlashWindowEx(ref FlashInfo info);
  readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 2 * 1024 * 1024 };
  string run, layout, pendingId, draftRevision;
  Dictionary<string, object> state, draft;
  Window bar, side;
  TextBlock active, status, autoLine, shortText, longText, notice, result, claudeUsage, codexUsage;
  Process owner;
  bool closeAfterReceipt;
  ProgressBar shortBar, longBar;
  ComboBox presets;
  TextBox presetName, order;
  Button next, cancel, quit, save, autoOff, quitAll;
  CheckBox pinned, locked, awayBox;
  // 10-21 away mode: how many permission requests were denied when last seen — a new one flashes the taskbar.
  long seenDenials; string seenAttention = "";
  DispatcherTimer timer;
  bool loading, dirty, sidebarVisible = true;
  IntPtr handle;
  HwndSourceHook hook;
  static Dictionary<string, object> Map(object x) { return x as Dictionary<string, object> ?? new Dictionary<string, object>(); }
  static object Get(object x, string key) { object value; return Map(x).TryGetValue(key, out value) ? value : null; }
  static string Text(object x) { return x == null ? "" : Convert.ToString(x, CultureInfo.InvariantCulture); }
  static bool Yes(object x) { return x is bool && (bool)x; }
  static double Number(object x, double fallback) { try { return x == null ? fallback : Convert.ToDouble(x, CultureInfo.InvariantCulture); } catch { return fallback; } }
  static object[] ArrayOf(object x) { return x as object[] ?? new object[0]; }
  T Find<T>(Window w, string name) where T : class { return w.FindName(name) as T; }
  Dictionary<string, object> Read(string path) {
    // The writer atomically replaces snapshots. Readers must allow replacement on Windows.
    using(var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
    using(var reader=new StreamReader(stream))return Map(json.DeserializeObject(reader.ReadToEnd()));
  }
  void WriteNew(string path, object value) { string temp = path + "." + Guid.NewGuid().ToString() + ".tmp"; File.WriteAllText(temp, json.Serialize(value)); File.Move(temp, path); }
  static Window WindowFrom(string body, string title, int width, int height) {
    return (Window)XamlReader.Parse("<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' Title='" + title + "' Width='" + width + "' Height='" + height + "' WindowStyle='None' ResizeMode='NoResize' Background='#101923' Foreground='#ECF1F7' FontFamily='Malgun Gothic' FontSize='13' Topmost='True'><Window.Resources><Style TargetType='Button'><Setter Property='Padding' Value='9,6'/><Setter Property='Margin' Value='0,4,6,4'/><Setter Property='Background' Value='#DEE8F2'/><Setter Property='Foreground' Value='#16222E'/></Style><Style TargetType='TextBox'><Setter Property='Padding' Value='7'/><Setter Property='Margin' Value='0,4,0,10'/></Style></Window.Resources>" + body + "</Window>");
  }
  [STAThread] public static void Main(string[] args) {
    if (args.Length < 1) return;
    var app = new SupervisorOverlay(); app.run = Path.GetFullPath(args[0]);
    app.layout = args.Length > 1 ? Path.GetFullPath(args[1]) : Path.Combine(app.run, "overlay-layout.json");
    // The launcher's process. When it is gone the run is over, even if the run never wrote its last state.
    int pid; if (args.Length > 2 && int.TryParse(args[2], out pid)) { try { app.owner = Process.GetProcessById(pid); } catch { return; } }
    app.ShutdownMode = ShutdownMode.OnExplicitShutdown;
    app.Build(); app.Run();
  }
  void Build() {
    bar = WindowFrom(@"<Border BorderBrush='#324255' BorderThickness='1' Padding='13'><StackPanel>
      <DockPanel x:Name='DragBar'><Button x:Name='Close' DockPanel.Dock='Right' Content='닫기' ToolTip='화면만 닫고 터미널 실행은 유지'/><Button x:Name='ShowSide' DockPanel.Dock='Right' Content='전환·종료'/><TextBlock x:Name='Active' FontSize='16' FontWeight='Bold' VerticalAlignment='Center' Text='Supervisor 연결 대기'/></DockPanel>
      <TextBlock x:Name='AutoLine' FontWeight='Bold' Margin='0,0,0,4' Text='Supervisor 연결 대기'/>
      <TextBlock x:Name='Status' Foreground='#AABCD0' Margin='0,0,0,6'/>
      <Grid Visibility='Collapsed'><Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition/></Grid.ColumnDefinitions>
        <StackPanel Margin='0,0,12,0'><TextBlock x:Name='ShortText' Text='5시간 · 모름'/><ProgressBar x:Name='ShortBar' Height='5' Maximum='100' Margin='0,5,0,0' Foreground='#52CBB4'/></StackPanel>
        <StackPanel Grid.Column='1'><TextBlock x:Name='LongText' Text='주간 · 모름'/><ProgressBar x:Name='LongBar' Height='5' Maximum='100' Margin='0,5,0,0' Foreground='#89A8FF'/></StackPanel>
      </Grid>
      <Grid Margin='0,10,0,0'><Grid.ColumnDefinitions><ColumnDefinition/><ColumnDefinition/></Grid.ColumnDefinitions>
        <TextBlock x:Name='ClaudeUsage' TextWrapping='Wrap' Margin='0,0,12,0'/>
        <TextBlock x:Name='CodexUsage' Grid.Column='1' TextWrapping='Wrap'/>
      </Grid><StackPanel Orientation='Horizontal' Margin='0,8,0,0'><Button x:Name='AutoOff' Content='자동 전환·오버레이 끄기' ToolTip='CLI는 그대로 둔다'/><Button x:Name='QuitAll' Content='CLI까지 정상 종료' ToolTip='응답이 끝나고 조용할 때 /exit. 작업 중엔 안 끊는다'/></StackPanel>
      <StackPanel Orientation='Horizontal' Margin='0,6,0,0'><CheckBox x:Name='Pinned' IsChecked='True' Foreground='#CBD7E4' Content='항상 위' Margin='0,0,16,0'/><CheckBox x:Name='Locked' Foreground='#CBD7E4' Content='위치 고정' Margin='0,0,16,0'/><CheckBox x:Name='Away' Foreground='#CBD7E4' Content='자리 비움' ToolTip='켜면 권한 창은 거절하고 기록·알림, 쓰다 만 글은 인계로 옮긴 뒤 넘긴다. 허용은 하지 않는다'/></StackPanel>
    </StackPanel></Border>", "Supervisor 상태", 760, 380);
    side = WindowFrom(@"<Border BorderBrush='#324255' BorderThickness='1' Padding='16'><StackPanel>
      <TextBlock x:Name='DragSide' Text='SUPERVISOR / 전환·종료' FontWeight='Bold' FontSize='17' Margin='0,0,0,16'/>
      <TextBlock x:Name='StartOrder' Foreground='#AABCD0' Margin='0,0,0,12'/>
      <Button x:Name='Next' Content='다음 AI로 전환 요청'/><StackPanel Orientation='Horizontal'><Button x:Name='Cancel' Content='요청 취소'/><Button x:Name='Quit' Content='실행 종료 요청'/></StackPanel>
      <TextBlock x:Name='Notice' Foreground='#B2CFEB' TextWrapping='Wrap' Margin='0,12,0,0'/><TextBlock x:Name='Result' Foreground='#F1D08A' TextWrapping='Wrap' Margin='0,10,0,0'/>
      <TextBlock Text='Ctrl + Alt + S · 사이드바 표시/숨김' Foreground='#8097AE' Margin='0,14,0,0'/>
    </StackPanel></Border>", "Supervisor 전환·종료", 330, 330);
    active = Find<TextBlock>(bar, "Active"); status = Find<TextBlock>(bar, "Status"); autoLine = Find<TextBlock>(bar, "AutoLine");
    autoOff = Find<Button>(bar, "AutoOff"); quitAll = Find<Button>(bar, "QuitAll");
    shortText = Find<TextBlock>(bar, "ShortText"); longText = Find<TextBlock>(bar, "LongText");
    claudeUsage = Find<TextBlock>(bar, "ClaudeUsage"); codexUsage = Find<TextBlock>(bar, "CodexUsage");
    shortBar = Find<ProgressBar>(bar, "ShortBar"); longBar = Find<ProgressBar>(bar, "LongBar");
    pinned = Find<CheckBox>(bar, "Pinned"); locked = Find<CheckBox>(bar, "Locked"); awayBox = Find<CheckBox>(bar, "Away");
    awayBox.Click += delegate { Send("away", new Dictionary<string,object>{{"on", awayBox.IsChecked == true}}); };
    notice = Find<TextBlock>(side, "Notice"); result = Find<TextBlock>(side, "Result");
    // Retired editor wiring: revive only for three or more AIs.
#if PRESETS_FOR_THREE_AIS
    presets = Find<ComboBox>(side, "Presets"); presetName = Find<TextBox>(side, "PresetName"); order = Find<TextBox>(side, "Order");
    save = Find<Button>(side, "Save");
#endif
    next = Find<Button>(side, "Next"); cancel = Find<Button>(side, "Cancel"); quit = Find<Button>(side, "Quit");
    Find<Button>(bar, "Close").Click += delegate { SaveLayout(); Shutdown(); };
    Find<Button>(bar, "ShowSide").Click += delegate { ToggleSide(); };
    Find<DockPanel>(bar, "DragBar").MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e) { if (locked.IsChecked != true && !(e.OriginalSource is Button)) { try { bar.DragMove(); } catch { } } };
    Find<TextBlock>(side, "DragSide").MouseLeftButtonDown += delegate { if (locked.IsChecked != true) { try { side.DragMove(); } catch { } } };
    pinned.Click += delegate { bar.Topmost = side.Topmost = pinned.IsChecked == true; SaveLayout(); };
    locked.Click += delegate { SaveLayout(); };
    bar.LocationChanged += delegate { if (bar.IsLoaded) SaveLayout(); }; side.LocationChanged += delegate { if (side.IsLoaded) SaveLayout(); };
#if PRESETS_FOR_THREE_AIS
    presets.SelectionChanged += delegate { if (!loading) { FillEditor(); dirty = true; } };
    presetName.TextChanged += delegate { if (!loading) dirty = true; }; order.TextChanged += delegate { if (!loading) dirty = true; };
    Find<Button>(side, "Reload").Click += delegate { dirty = false; LoadDraft(); };
#endif
    next.Click += delegate { Send("switch", null); }; cancel.Click += delegate { Send("cancel", null); }; quit.Click += delegate { Send("quit", null); };
    autoOff.Click += delegate { if (Send("auto-off", null)) closeAfterReceipt = true; }; quitAll.Click += delegate { Send("quit", null); };
#if PRESETS_FOR_THREE_AIS
    save.Click += delegate { SavePreset(); };
#endif
    bar.SourceInitialized += delegate {
      handle = new WindowInteropHelper(bar).Handle;
      hook = delegate(IntPtr hwnd, int msg, IntPtr w, IntPtr l, ref bool handled) { if (msg == 0x0312 && w.ToInt32() == 1973) { ToggleSide(); handled = true; } return IntPtr.Zero; };
      HwndSource.FromHwnd(handle).AddHook(hook);
      if (!RegisterHotKey(handle, 1973, 0x4003, 0x53)) result.Text = "단축키가 다른 앱에서 사용 중이야. 전환·종료 버튼으로 열 수 있어.";
    };
    Exit += delegate { if (timer != null) timer.Stop(); if (handle != IntPtr.Zero) UnregisterHotKey(handle, 1973); };
    LoadLayout(); bar.Show(); side.Show(); if (!sidebarVisible) side.Hide();
    timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(500) }; timer.Tick += delegate { Refresh(); }; timer.Start(); Refresh();
  }
  void Flash() {
    if (handle == IntPtr.Zero) return;
    var info = new FlashInfo { hwnd = handle, flags = 3 | 12, count = 5, timeout = 0 }; info.size = (uint)Marshal.SizeOf(info);
    try { FlashWindowEx(ref info); } catch { }
  }
  void ToggleSide() { sidebarVisible = !side.IsVisible; if (sidebarVisible) side.Show(); else side.Hide(); SaveLayout(); }
  void LoadLayout() {
    double left = SystemParameters.VirtualScreenLeft, top = SystemParameters.VirtualScreenTop, width = SystemParameters.VirtualScreenWidth, height = SystemParameters.VirtualScreenHeight;
    Dictionary<string, object> saved = null; try { saved = Read(layout); } catch { }
    bar.Left = Math.Max(left, Math.Min(Number(Get(saved,"barLeft"), left + 80), left + width - bar.Width));
    bar.Top = Math.Max(top, Math.Min(Number(Get(saved,"barTop"), top + 40), top + height - bar.Height));
    side.Left = Math.Max(left, Math.Min(Number(Get(saved,"sideLeft"), left + 80), left + width - side.Width));
    side.Top = Math.Max(top, Math.Min(Number(Get(saved,"sideTop"), top + 240), top + height - side.Height));
    if (saved != null) { pinned.IsChecked = Yes(Get(saved,"pinned")); locked.IsChecked = Yes(Get(saved,"locked")); sidebarVisible = !saved.ContainsKey("sidebarVisible") || Yes(Get(saved,"sidebarVisible")); }
    bar.Topmost = side.Topmost = pinned.IsChecked == true;
  }
  void SaveLayout() {
    try {
      Directory.CreateDirectory(Path.GetDirectoryName(layout));
      var value = new Dictionary<string, object> { {"barLeft",bar.Left},{"barTop",bar.Top},{"sideLeft",side.Left},{"sideTop",side.Top},{"pinned",pinned.IsChecked==true},{"locked",locked.IsChecked==true},{"sidebarVisible",sidebarVisible} };
      string temp = layout + "." + Guid.NewGuid().ToString() + ".tmp"; File.WriteAllText(temp,json.Serialize(value));
      if (File.Exists(layout)) File.Replace(temp,layout,null); else File.Move(temp,layout);
    } catch { }
  }
  bool Connected() { DateTime when; return state != null && Yes(Get(state,"running")) && DateTime.TryParse(Text(Get(state,"heartbeat_at")),null,DateTimeStyles.RoundtripKind,out when) && (DateTime.UtcNow - when.ToUniversalTime()).TotalSeconds <= 5 && (DateTime.UtcNow - when.ToUniversalTime()).TotalSeconds >= -1; }
  static string PhaseLabel(string phase) {
    switch (phase) {
      case "awaiting-prompt": return "첫 입력 대기";
      case "idle": return "입력 대기";
      case "running": return "응답 중";
      case "starting": return "시작 중";
      case "ending": return "종료 중";
      case "exited": return "종료됨";
      case "failed": return "응답 실패";
      case "interrupted": return "응답 중단";
      default: return "상태 확인 중";
    }
  }
  void Close() { SaveLayout(); Shutdown(); }
  void Refresh() {
    if (owner != null && owner.HasExited) { Close(); return; }
    try { state = Read(Path.Combine(run,"state.json")); } catch { }
    // Automatic switching and the overlay were turned off (button or "sup off"), or the run ended.
    if (Yes(Get(state,"overlay_close")) || (state != null && Get(state,"running") is bool && !Yes(Get(state,"running")))) { Close(); return; }
    bool connected = Connected();
    var auto = Get(state,"auto_status");
    autoLine.Text = !connected ? "Supervisor 꺼짐 · 실행 연결 없음" : "Supervisor 켜짐 · " + (Text(Get(auto,"text")).Length > 0 ? Text(Get(auto,"text")) : "자동 전환 상태 모름");
    autoLine.Foreground = new SolidColorBrush(connected && Yes(Get(auto,"on")) ? Color.FromRgb(0x52,0xCB,0xB4) : Color.FromRgb(0xF1,0xD0,0x8A));
    autoOff.IsEnabled = connected && !Yes(Get(state,"auto_off")); quitAll.IsEnabled = connected;
    awayBox.IsEnabled = connected; if (pendingId == null) awayBox.IsChecked = Yes(Get(state,"away"));
    string backend = Text(Get(state,"backend")), nextBackend = Text(Get(state,"next_backend"));
    active.Text = backend.Length == 0 ? "Supervisor 연결 대기" : backend + (nextBackend.Length == 0 ? "" : "  →  " + nextBackend);
    string phase = Text(Get(state,"phase"));
    status.Text = !connected ? "실행 연결 없음 · 사용량 모름" : Yes(Get(state,"demo")) ? "모의 실행 · 모델을 호출하지 않음" : phase == "awaiting-exit" ? "현재 CLI의 종료를 기다리는 중" : "실제 CLI 연결 · " + PhaseLabel(Text(Get(Get(state,"observation"),"phase")));
    var observation = Get(state,"observation");
    claudeUsage.Text = Text(Get(Get(state,"usage_labels"),"claude"));
    codexUsage.Text = Text(Get(Get(state,"usage_labels"),"codex"));
    if (!connected) { claudeUsage.Text += "\n실행 연결 없음 · 마지막 표시"; codexUsage.Text += "\n실행 연결 없음 · 마지막 표시"; }
    DateTime observed; bool fresh = connected && DateTime.TryParse(Text(Get(observation,"observed_at")),null,DateTimeStyles.RoundtripKind,out observed) && (DateTime.UtcNow-observed.ToUniversalTime()).TotalSeconds <= 90;
    Gauge(Get(observation,"short"), fresh, shortText, shortBar, "5시간"); Gauge(Get(observation,"long"), fresh, longText, longBar, "주간");
    // 10-21: no live reading (between two CLIs, a CLI that has not reported yet): the last one, with when it was received.
    var last = Get(state,"last_usage");
    if (!fresh && last != null) { Remembered(Get(last,"short"), Get(last,"observed_at"), shortText, shortBar, "5시간"); Remembered(Get(last,"long"), Get(last,"observed_at"), longText, longBar, "주간"); }
    notice.Text = Text(Get(state,"instruction"));
    if (notice.Text.Length == 0) notice.Text = "전환 요청 후 CLI에서 /exit를 입력하면 다음 AI가 같은 터미널에 열려.";
    next.IsEnabled = connected && Yes(Get(state,"alive")) && Get(state,"pending") == null && nextBackend.Length > 0;
    cancel.IsEnabled = connected && Get(state,"pending") != null; quit.IsEnabled = connected;
    if (pendingId != null) {
      string receipt = Path.Combine(run,"receipts",pendingId+".json");
      if (File.Exists(receipt)) {
        try { var r=Read(receipt); result.Text=Yes(Get(r,"ok")) ? "반영했어. " + Text(Get(r,"message")) : Text(Get(r,"message")); if (Yes(Get(r,"ok")) && Get(r,"revision") != null) { dirty=false; LoadDraft(); } pendingId=null;
          if (closeAfterReceipt && Yes(Get(r,"ok"))) { Close(); return; } closeAfterReceipt=false; } catch { }
      }
    }
#if PRESETS_FOR_THREE_AIS
    save.IsEnabled = connected && draft != null;
    if (!dirty && Get(Get(state,"presets"),"document") != null && draftRevision != Text(Get(Get(state,"presets"),"revision"))) LoadDraft();
#endif
    Find<TextBlock>(side, "StartOrder").Text = Text(Get(state,"preset_name"));
    if (Get(state,"last_problem") != null) result.Text=Text(Get(state,"last_problem"));
    // 10-21 away mode: permission requests answered with a denial. Said here, and the taskbar flashes once per new one.
    long denied = (long)Number(Get(Get(state,"away_denials"),"count"), 0);
    if (denied > seenDenials) { seenDenials = denied; Flash(); }
    // 10-25: something only the person can do now (a folder-trust screen) — said here, and in away mode the taskbar flashes once.
    // Before that, a warning that the next CLI will stop at one (Codex does not trust the folder yet).
    string attention = Text(Get(Get(state,"attention"),"text")), attentionAt = Text(Get(Get(state,"attention"),"at")), trustWarning = Text(Get(state,"trust_warning"));
    if (attentionAt.Length > 0 && attentionAt != seenAttention) { seenAttention = attentionAt; if (Yes(Get(state,"away"))) Flash(); }
    if (Get(state,"last_problem") == null && attention.Length > 0) result.Text = attention;
    else if (Get(state,"last_problem") == null && trustWarning.Length > 0) result.Text = trustWarning;
    else if (Get(state,"last_problem") == null && denied > 0 && Yes(Get(state,"away")))
      result.Text = Text(Get(Get(state,"away_denials"),"last_source"))=="esc" ? "자리 비움 · 승인 창 거절(Esc)" : "자리 비움 · 권한 요청 " + denied + "건 거절함 (마지막 " + Text(Get(Get(state,"away_denials"),"last_tool")) + ", " + Text(Get(Get(state,"away_denials"),"last_at")) + ")";
    // 10-21: a half-written line moved out of the input box before a switch (the person was away). Shown until the run ends.
    else if (Get(state,"draft") != null) result.Text="쓰다 만 입력을 인계로 옮기고 지웠어 (" + Text(Get(Get(state,"draft"),"chars")) + "자): " + Text(Get(Get(state,"draft"),"text"));
  }
  void Gauge(object window, bool fresh, TextBlock label, ProgressBar barValue, string name) {
    double used=Number(Get(window,"used_percent"),-1), reset=Number(Get(window,"resets_at"),0);
    if (!fresh || used<0 || used>100 || reset <= (DateTime.UtcNow-new DateTime(1970,1,1)).TotalSeconds) { label.Text=name+" · 모름"; barValue.Value=0; return; }
    label.Text=name+" 사용 "+Math.Round(used)+"% · 남음 "+Math.Round(100-used)+"%"; barValue.Value=used;
  }
  void Remembered(object window, object observedAt, TextBlock label, ProgressBar barValue, string name) {
    double used=Number(Get(window,"used_percent"),-1); DateTime at;
    if (used<0 || used>100 || !DateTime.TryParse(Text(observedAt),null,DateTimeStyles.RoundtripKind,out at)) return;
    label.Text=name+" 사용 "+Math.Round(used)+"% · "+at.ToLocalTime().ToString("HH:mm")+" 기준(마지막 값)"; barValue.Value=used;
  }
  void LoadDraft() {
    object document=Get(Get(state,"presets"),"document"); if(document==null)return;
    loading=true; draft=Map(json.DeserializeObject(json.Serialize(document))); draftRevision=Text(Get(Get(state,"presets"),"revision"));
    presets.Items.Clear(); object[] slots=ArrayOf(Get(draft,"slots"));
    for(int i=0;i<slots.Length;i++)presets.Items.Add((i+1)+" · "+(slots[i]==null?"빈 칸":Text(Get(slots[i],"name"))));
    presets.SelectedIndex=(int)Number(Get(draft,"selected"),0); FillEditor(); loading=false; dirty=false;
  }
  void FillEditor() {
    if(draft==null||presets.SelectedIndex<0)return; bool old=loading; loading=true;
    object slot=ArrayOf(Get(draft,"slots"))[presets.SelectedIndex]; presetName.Text=Text(Get(slot,"name"));
    var chain=ArrayOf(Get(slot,"chain")); var names=new List<string>(); foreach(object id in chain)names.Add(Text(id)); order.Text=String.Join(", ",names.ToArray()); loading=old;
  }
  void SavePreset() {
    if(draft==null||presets.SelectedIndex<0)return;
    int index=presets.SelectedIndex; object[] slots=ArrayOf(Get(draft,"slots"));
    var chain=new List<string>(); foreach(string id in order.Text.Split(','))if(id.Trim().Length>0)chain.Add(id.Trim());
    string idValue=Text(Get(slots[index],"id")); if(idValue.Length==0)idValue="slot-"+(index+1);
    slots[index]=new Dictionary<string,object>{{"id",idValue},{"name",presetName.Text},{"chain",chain.ToArray()}}; draft["selected"]=index;
    Send("save-presets",new Dictionary<string,object>{{"document",draft},{"revision",draftRevision}});
  }
  bool Send(string type, Dictionary<string,object> fields) {
    if(!Connected()){result.Text="실행 중인 연결이 없어.";return false;}
    try {
      string id=Guid.NewGuid().ToString(); var command=fields??new Dictionary<string,object>();
      command["id"]=id; command["type"]=type; command["run_id"]=Get(state,"run_id"); command["generation"]=Get(state,"generation");
      WriteNew(Path.Combine(run,"commands",id+".json"),command); pendingId=id; result.Text="요청을 확인하는 중…"; return true;
    } catch { result.Text="요청 저장 실패. 연결을 확인해 줘."; return false; }
  }
}
