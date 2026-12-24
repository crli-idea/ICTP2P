using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Reflection;
using System.Drawing;
using System.ServiceProcess;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

class Desktop {
    static readonly string App = Assembly.GetExecutingAssembly().Location;
    static readonly string Root = Path.GetDirectoryName(App);
    static readonly string Bin = Path.Combine(Root, "app", "bin");
#if LEGACY
    static readonly string SystemDir = Environment.SystemDirectory;
    static readonly string SSH = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"ssh");
    static readonly string Engine = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"ICTP2P","Network");
    static readonly string Daemon = Path.Combine(Engine,"tailscaled.exe");
    static readonly string Config = Path.Combine(SSH,"sshd_config");
    static readonly string CaPath = Path.Combine(SSH,"ictp-desktop-ca.pub");
    const string Begin = "# ICTP2P desktop begin";
    const string End = "# ICTP2P desktop end";

#endif
    [STAThread]
    static int Main(string[] args) {
        Application.EnableVisualStyles();
        try {
#if LEGACY
            if (args.Length>0) {
                string verb=args[0];
                if (!Regex.IsMatch(verb,@"\A(network|start|remove|trust|untrust|openssh|client)\z")) return 2;
                if (verb=="trust") {
                    if(args.Length!=3 || !Regex.IsMatch(args[1],@"\A[a-zA-Z_][a-zA-Z0-9_.-]{0,63}\z") ||
                       !Regex.IsMatch(args[2],@"^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}\z")) return 2;
                } else if(args.Length!=1) return 2;
                if(!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)){
                    var p=Process.Start(new ProcessStartInfo(App,String.Join(" ",args)){UseShellExecute=true,Verb="runas",WorkingDirectory=SystemDir,WindowStyle=ProcessWindowStyle.Hidden});
                    p.WaitForExit();
                    return p.ExitCode;
                }
                if (verb=="trust" || verb=="untrust") SetTrust(verb=="trust",args);
                else if(verb=="openssh" || verb=="client") OpenSSH(verb=="openssh");
                else Network(verb);
                return 0;
            }
#endif
            return Run();
        } catch (Exception ex) {
            if(Environment.GetEnvironmentVariable("ICTP_UPDATE_READY")!=null) return 1;
            MessageBox.Show(ex.Message,"ICTP2P",MessageBoxButtons.OK,MessageBoxIcon.Warning);
            return 1;
        }
    }

    static int Run() {
        string sid=WindowsIdentity.GetCurrent().User.Value;
        bool first;
        using(var signal=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\ICTP2P-"+sid,out first)){
            if(!first){signal.Set();return 0;}
#if LEGACY
            var start = new ProcessStartInfo(Path.Combine(Bin,"node.exe"),"server.mjs"){
#else
            var start = new ProcessStartInfo(Path.Combine(Bin,"ictp-client.exe")){
#endif
                WorkingDirectory=Path.Combine(Root,"app"),CreateNoWindow=true,UseShellExecute=false,
                RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8
            };
            start.EnvironmentVariables.Remove("NODE_OPTIONS");
            start.EnvironmentVariables.Remove("NODE_PATH");
            start.EnvironmentVariables.Remove("ICTP_TOKEN");
            start.EnvironmentVariables["ICTP_PANEL_PARENT"]=Process.GetCurrentProcess().Id.ToString();
            string updateEvent=@"Local\ICTP2P-apply-"+Guid.NewGuid().ToString("N");
            start.EnvironmentVariables["ICTP_UPDATE_EVENT"]=updateEvent;
            start.EnvironmentVariables.Remove("ICTP_UPDATE_WORKER");
            using(var apply=new EventWaitHandle(false,EventResetMode.AutoReset,updateEvent))
            using(var proc=Process.Start(start))
            using(var tray=new NotifyIcon()){
                string url=proc.StandardOutput.ReadLine();
                if(url==null || !Regex.IsMatch(url,@"^http://127\.0\.0\.1:\d+/#[-_a-zA-Z0-9]+$"))
                    throw new Exception("无法启动本机管理页，请确认已完整解压 ZIP。");
                proc.BeginErrorReadLine();
                Action open=()=>Process.Start(new ProcessStartInfo(url){UseShellExecute=true});
                tray.Icon=Icon.ExtractAssociatedIcon(App);
                tray.Text="ICTP2P · 本机控制台";
                Action quit=()=> {
                        if(!proc.HasExited) {
                            try {
                                using(var client=new System.Net.WebClient()){
                                    client.Proxy=null;
                                    client.Headers["Authorization"]="Bearer "+new Uri(url).Fragment.Substring(1);
                                    client.Headers["Content-Type"]="application/json";
                                    client.UploadString(new Uri(url).GetLeftPart(UriPartial.Authority)+"/api/quit","{}");
                                }
                            } catch { if(!proc.HasExited) proc.Kill(); }
                        }
                };
                tray.ContextMenu=new ContextMenu(new []{
                    new MenuItem("打开控制台",(s,e)=>open()),
                    new MenuItem("退出控制台并停止下载",(s,e)=>quit())
                });
                tray.DoubleClick+=(s,e)=>open();
                tray.Visible=true;
                using(var timer=new System.Windows.Forms.Timer{Interval=500}){
                    timer.Tick+=(s,e)=>{ if(proc.HasExited) Application.Exit(); else if(apply.WaitOne(0)) quit(); else if(signal.WaitOne(0)) open(); };
                    timer.Start();
                    string ready=Environment.GetEnvironmentVariable("ICTP_UPDATE_READY");
                    if(ready!=null) {
                        try {
                            var request=System.Net.WebRequest.Create(new Uri(url).GetLeftPart(UriPartial.Authority)+"/");
                            request.Proxy=null;
                            request.Timeout=8000;
                            using(var response=request.GetResponse()) {}
                        } catch { quit(); return 1; }
                        using(var ack=EventWaitHandle.OpenExisting(ready)) ack.Set();
                        Environment.SetEnvironmentVariable("ICTP_UPDATE_READY",null);
                        var worker=Environment.GetEnvironmentVariable("ICTP_UPDATE_WORKER");
                        Environment.SetEnvironmentVariable("ICTP_UPDATE_WORKER",null);
                        ThreadPool.QueueUserWorkItem(delegate {
                            try {
                                using(var updater=Process.GetProcessById(Int32.Parse(worker))) {
                                    var path=updater.MainModule.FileName;
                                    var folder=Path.GetDirectoryName(path);
                                    if(Path.GetDirectoryName(folder)!=Root || Path.GetFileName(path)!="apply.exe" ||
                                       !Regex.IsMatch(Path.GetFileName(folder),@"^\.ictp-update-[a-f0-9]{32}$")) return;
                                    updater.WaitForExit();
                                    File.Delete(path);
                                    Directory.Delete(folder,false);
                                }
                            } catch (Exception) { /* A failed update may retain its backup. */ }
                        });
                    }
                    try{open();Application.Run();}finally{tray.Visible=false;if(!proc.HasExited) proc.Kill();}
                }
            }
        }
        return 0;
    }

#if LEGACY
    static string Call(string file,string args,int ms=30000){
        using(var proc=Process.Start(new ProcessStartInfo(Path.Combine(SystemDir,file),args){
            WorkingDirectory=SystemDir,UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true
        })){
            var stdout=proc.StandardOutput.ReadToEndAsync();
            var stderr=proc.StandardError.ReadToEndAsync();
            if(!proc.WaitForExit(ms)){proc.Kill();throw new Exception("操作超时，请检查系统服务。");}
            if(proc.ExitCode!=0)throw new Exception(file+" 操作失败 "+stderr.Result+" "+stdout.Result);
            return stdout.Result;
        }
    }
    static void CheckFile(string file,string expected){
        using(var h=SHA256.Create())
        using(var stream=File.OpenRead(file)){
            if(BitConverter.ToString(h.ComputeHash(stream)).Replace("-","")!=expected)
                throw new Exception("组网组件与发布版本不一致，请重新解压。");
        }
    }
    static void StartService(string name,bool restart){
        using(var service=new ServiceController(name)){
            var wait=TimeSpan.FromSeconds(25);
            if(restart && service.Status==ServiceControllerStatus.Running){
                service.Stop();service.WaitForStatus(ServiceControllerStatus.Stopped,wait);
            }
            service.Refresh();
            if(service.Status==ServiceControllerStatus.Stopped)service.Start();
            service.WaitForStatus(ServiceControllerStatus.Running,wait);
        }
    }
    static void Network(string verb){
        if(verb=="start"){StartService("Tailscale",false);return;}
        if(verb=="remove"){
            string path=Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\Tailscale","ImagePath","") as string;
            if(!String.Equals(path,"\""+Daemon+"\"",StringComparison.OrdinalIgnoreCase))throw new Exception("此组网服务不属于 ICTP2P。");
            using(var svc=new ServiceController("Tailscale")){
                if(svc.Status!=ServiceControllerStatus.Stopped){svc.Stop();svc.WaitForStatus(ServiceControllerStatus.Stopped,TimeSpan.FromSeconds(25));}
            }
            Call("sc.exe","delete Tailscale");
            return;
        }
        foreach(var s in ServiceController.GetServices()){
            if(s.ServiceName.Equals("Tailscale",StringComparison.OrdinalIgnoreCase))throw new Exception("已经有 Tailscale 服务，请直接使用。");
        }
        Directory.CreateDirectory(Engine);
        foreach(var dir in new []{Engine,Path.GetDirectoryName(Engine)}){
            if((File.GetAttributes(dir)&FileAttributes.ReparsePoint)!=0)throw new Exception("组网安装目录不能是链接。");
        }
        foreach(var name in new []{"tailscaled.exe","wintun.dll"}){
            var dst=Path.Combine(Engine,name);
            var expected=name=="tailscaled.exe"?"F3FD064EA705F36B073A54DEE231F1AC16F265E3B01BAAA9552BC17DC75F1BC5":"E5DA8447DC2C320EDC0FC52FA01885C103DE8C118481F683643CACC3220DAFCE";
            if(!File.Exists(dst))File.Copy(Path.Combine(Bin,name),dst);
            CheckFile(dst,expected);
        }
        Call("sc.exe","create Tailscale binPath= \"\\\""+Daemon+"\\\"\" start= auto depend= Dnscache/iphlpsvc/netprofm/WinHttpAutoProxySvc DisplayName= \"ICTP2P Network (Tailscale)\"");
        try{StartService("Tailscale",false);}catch{Call("sc.exe","delete Tailscale");throw;}
    }
    static void OpenSSH(bool server){
        string kind=server?"Server":"Client";
        string path=Path.Combine(SystemDir,"OpenSSH",server?"sshd.exe":"ssh.exe");
        if(!File.Exists(path)){
            Call(@"WindowsPowerShell\v1.0\powershell.exe","-NoProfile -NonInteractive -Command \"$ErrorActionPreference='Stop'; Add-WindowsCapability -Online -Name OpenSSH."+kind+"~~~~0.0.1.0 | Out-Null\"",600000);
        }
        if(!File.Exists(path))throw new Exception("Windows 组件尚未就绪，请检查 Windows 更新或重启。");
        if(server){
            Call("sc.exe","config sshd start= auto");
            StartService("sshd",false);
        }
    }
    static void SetTrust(bool enable,string[] args){
        string old=File.ReadAllText(Config);
        string pattern=@"(?ms)^# ICTP2P desktop begin\r?\n.*?^# ICTP2P desktop end(?:\r?\n|$)";
        string clean=Regex.Replace(old,pattern,"");
        if(clean.Contains(Begin) || clean.Contains(End))throw new Exception("原有 CA 配置不完整，请检查 sshd_config。");
        if(!enable && old==clean)throw new Exception("本工具没有管理该信任配置。");
        if(enable && (old!=clean || File.Exists(CaPath) || Regex.IsMatch(clean,@"(?im)^\s*TrustedUserCAKeys\s+")))
            throw new Exception("存在原有 CA 配置，不会覆盖。");
        string next=clean;
        if(enable){
            if(!clean.EndsWith("\n"))next+="\r\n";
            next+=Begin+"\r\nMatch User "+args[1]+" Address 100.64.0.0/10,fd7a:115c:a1e0::/48\r\n    TrustedUserCAKeys "+CaPath.Replace('\\','/')+"\r\n"+End+"\r\n";
        }
        var backup=Config+".ictp-"+DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
        File.Copy(Config,backup);
        bool wrote=false,attempted=false;
        try{
            if(enable){
                using(var f=new FileStream(CaPath,FileMode.CreateNew,FileAccess.Write))
                using(var w=new StreamWriter(f,Encoding.ASCII)){wrote=true;w.WriteLine("ssh-ed25519 "+args[2]);}
            }
            File.WriteAllText(Config,next,new UTF8Encoding(false));
            Call(@"OpenSSH\sshd.exe","-t");
            if(enable){
                string policy=Call(@"OpenSSH\sshd.exe","-T -C user="+args[1]+",host=local,addr=100.64.0.8");
                if(policy.IndexOf("trustedusercakeys "+CaPath.Replace('\\','/'),StringComparison.OrdinalIgnoreCase)<0)
                    throw new Exception("OpenSSH 未选中对应 CA。");
            }
            attempted=true;
            StartService("sshd",true);
            if(!enable && File.Exists(CaPath))File.Move(CaPath,backup+".pub");
        }catch{
            File.Copy(backup,Config,true);
            if(wrote)File.Delete(CaPath);
            if(attempted)StartService("sshd",true);
            throw;
        }
    }
#endif
}
