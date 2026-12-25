using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Threading;
using Hyperglide;
using Hyperglide.Backends;
using Hyperglide.Bar;
using Hyperglide.Core;
using Hyperglide.Platform;
using Native = Hyperglide.Bar.Native;
namespace T4.ScreenHelper;

/// <param name="Mode">"show" only draws; "do" also clicks and types.</param>
/// <param name="App">The app to bring to the front first. Null: the last one used before T4 Corpo.</param>
/// <param name="CallerPids">T4 Corpo's own processes, whose windows are the subject only when `App` names them.</param>
internal sealed record Request(string Task, string Mode, string? App, string ClaudePath, string Model, string WorkingDirectory, int[]? CallerPids);

internal sealed record Reply(string Status, string Answer, string? Window, int InputTokens, int CachedTokens, int OutputTokens, int Actions);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(Request)), JsonSerializable(typeof(Reply))]
internal sealed partial class Wire : JsonSerializerContext;

/// <summary>One task per process: a request on standard input, a reply line on standard output. After the reply it guides the user from
/// step to step for as long as they follow; T4 Corpo ends the process sooner when the next task starts.</summary>
internal static class Program
{
    private static readonly TimeSpan TaskLimit = TimeSpan.FromSeconds(150), DrawingsStay = TimeSpan.FromSeconds(90);

    [STAThread]
    private static int Main()
    {
        Timing.Mark("main");
        using var output = new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { AutoFlush = true };
        using var input = new StreamReader(Console.OpenStandardInput(), new System.Text.UTF8Encoding(false));
        Request request;
        try { request = JsonSerializer.Deserialize(input.ReadLine() ?? "", Wire.Default.Request) ?? throw new JsonException("no request"); }
        catch (JsonException e) { output.WriteLine(JsonSerializer.Serialize(new Reply("stuck", e.Message, null, 0, 0, 0, 0), Wire.Default.Reply)); return 2; }

        Timing.Mark("request read");
        // Everything runs on one dispatcher, as in Hyperglide itself.
        var ui = Dispatcher.CurrentDispatcher;
        SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(ui));
        ui.BeginInvoke(async () =>
        {
            void Answer(Reply reply) => output.WriteLine(JsonSerializer.Serialize(reply, Wire.Default.Reply));
            try { await new Job(request).RunAsync(Answer, DrawingsStay, TaskLimit); }
            catch (Exception e) { Answer(new("stuck", e.Message, null, 0, 0, 0, 0)); }
            ui.InvokeShutdown();
        });
        Dispatcher.Run();
        return 0;
    }
}

/// <summary>When each part happened, on standard error, for whoever measures it.</summary>
internal static class Timing
{
    private static readonly bool On = Environment.GetEnvironmentVariable("T4_SCREEN_HELPER_TIMES") == "1";
    public static void Mark(string what)
    {
        if (On) Console.Error.WriteLine($"TIME {(DateTime.Now - Process.GetCurrentProcess().StartTime).TotalMilliseconds:0} {what}");
    }
}

internal sealed class Job(Request request) : IAgentUI
{
    private const string ShowRules = """


        # This task
        You explain by drawing. Only `arrow`, `box`, `circle`, `highlight`, `note`, `draw`, `clear`, `say`, `look` and `done` work; you can't click, type or open anything. Mark every control the user needs, in the order they use them, each with a caption of 1–5 words. If a step is behind a menu or on another page, mark only the control that leads there: when the user has clicked it you get the new screen and mark the next one. Never mark a control you can't see. Call controls by the name they have on screen, untranslated. The user is waiting for the first arrow: draw it at once, without weighing alternatives, and write nothing outside the actions. End with one `say` of at most two sentences: what to click now and where it leads, then `done`. Write in the language of the task.
        """;
    private const string DoRules = """


        # This task
        Another assistant passes on what the user wants. End with one `say` that gives the result or what is left to do, in the language of the task, then `done`. In Calculator type the whole sum at once, such as `type "125*8="`, after `key esc`.
        """;

    private readonly bool showOnly = request.Mode != "do";
    private readonly List<string> said = [];
    private string? error, declined;
    private int inputTokens, cachedTokens, outputTokens;

    public async Task RunAsync(Action<Reply> answer, TimeSpan drawingsStay, TimeSpan limit)
    {
        // Nothing is saved: these settings live only in this process.
        var settings = new AppSettings { KeepAnnotations = true, DismissOnMouseMove = false };
        Timing.Mark("job");
        using var tracker = new ForegroundTracker();
        using var perception = new PerceptionEngine(settings, tracker);
        Timing.Mark("perception");
        var prompt = SystemPrompt.Build("", false) + (showOnly ? ShowRules : DoRules);
        // T4 Corpo's default is the bare name; then, and for npm's script, Hyperglide finds the program itself.
        var claude = request.ClaudePath is "claude" ? "" : request.ClaudePath;
        var frozen = new AgentSettings { Model = request.Model, Effort = "low", MaxStepsPerTask = 20, InstantCommands = false, ClaudePath = claude };
        if (ClaudeCLI.MakeLaunchConfig(frozen, prompt) is not { } launch) { answer(Make("stuck", "Claude Code was not found.", 0)); return; }
        launch = launch with { WorkingDirectory = request.WorkingDirectory };
        var session = new Counting(new ClaudeSession(() => launch, false), Count);
        using var overlay = new Overlay(settings, new StudioMode(settings));
        var executor = new Limited(new ActionExecutor(perception, overlay, settings, tracker), showOnly);
        var agent = new AgentController(session, perception, executor, this, () => frozen, _ => launch) { LocateCli = _ => Task.FromResult(true) };
        // It starts while the window comes to the front.
        agent.Prewarm();
        Timing.Mark("model starting");
        nint before = Native.GetForegroundWindow();
        if (!await BringForwardAsync())
        {
            session.Shutdown();
            answer(Make("stuck", error ?? $"Could not bring {request.App ?? "another window"} to the front.", 0));
            return;
        }
        Timing.Mark("window in front");
        using var activity = new UserActivityMonitor();
        var panel = showOnly ? new GuidePanel() : null;
        bool stopped = false, dismissed = false, busy = false;
        if (panel is not null)
        {
            panel.CloseClicked += () => dismissed = true;
            panel.Busy(Words.Looking);
            panel.Present(Native.WindowRect(Native.GetForegroundWindow()).Center, []);
        }
        Timing.Mark("panel");
        // A window that was in front already has its content.
        if (Native.GetForegroundWindow() != before) await SettleAsync(perception);
        Timing.Mark("window settled");
        var window = ForegroundTracker.FrontApp?.Name;
        activity.OnDoubleEscape = () => { dismissed = true; if (agent.Phase.IsBusy) { stopped = true; agent.Stop(); } };
        // Drawing needs no quiet mouse; clicking does.
        activity.OnUserTakeover = () => { if (!showOnly && agent.Phase.IsBusy) { stopped = true; agent.Stop(); } };
        activity.Start();
        agent.OnPhaseChange = p => { busy |= p.IsBusy; activity.AgentActive = p.IsBusy; };
        // True when it ran out of time.
        async Task<bool> TurnAsync(string instruction)
        {
            var clock = Stopwatch.StartNew();
            busy = false;
            agent.Submit(instruction, InputSource.Typed);
            Timing.Mark("submitted");
            while (clock.Elapsed < limit)
            {
                await Task.Delay(40);
                if (dismissed && agent.Phase.IsBusy) { stopped = true; agent.Stop(); }
                if (!agent.Phase.IsBusy && (busy || agent.Phase.Kind == AgentPhaseKind.Error)) return false;
            }
            agent.Stop();
            return true;
        }
        try
        {
            perception.NoteTaskStarted();
            bool late = await TurnAsync(request.Task);
            Timing.Mark("answer");
            var text = string.Join("\n", said);
            answer((late, stopped, declined, agent.Phase) switch
            {
                (true, _, _, _) => Make("stuck", "It took too long. " + text, executor.Performed, window),
                (_, true, _, _) => Make("stopped", "The user stopped it. " + text, executor.Performed, window),
                (_, _, { } what, _) => Make("declined", "The user declined: " + what, executor.Performed, window),
                (_, _, _, { Kind: AgentPhaseKind.Error, Message: var message }) => Make("stuck", message ?? error ?? "It failed.", executor.Performed, window),
                _ => Make("done", text, executor.Performed, window),
            });
            if (panel is null || late || dismissed || !overlay.HasAnnotations) return;
            var guide = new Guide(perception, overlay, activity, panel, IsCaller, () => dismissed, async () =>
            {
                said.Clear();
                error = null;
                bool ranOut = await TurnAsync($"The user followed your drawing and the screen has changed. The task is still: {request.Task}\nMark the control they need next, then one short `say` for this step only, in the language of the task, then `done`. When the very setting they asked about is on screen, mark that. If nothing is left to do, draw nothing and `say` in a few words that it is done.");
                return ranOut || agent.Phase.Kind == AgentPhaseKind.Error ? null : said.LastOrDefault() ?? "";
            });
            await guide.RunAsync(text, drawingsStay);
        }
        finally { panel?.Close(); session.Shutdown(); perception.StopCapture(); }
    }

    private Reply Make(string status, string answer, int actions, string? window = null) =>
        new(status, answer.Trim(), window, inputTokens, cachedTokens, outputTokens, actions);

    private void Count(TurnResult t)
    {
        inputTokens += (t.InputTokens ?? 0) + (t.CacheCreationTokens ?? 0);
        cachedTokens += t.CacheReadTokens ?? 0;
        outputTokens += t.OutputTokens ?? 0;
        Timing.Mark($"tokens new {t.InputTokens + t.CacheCreationTokens} cached {t.CacheReadTokens} out {t.OutputTokens}");
    }

    /// <summary>A window that was just opened first has only its frame; asked about that, the model answers from memory.
    /// Waits until the screen stays the same for a moment, with more than a bare title bar: a page often shows its heading first.</summary>
    /// <param name="old">The screen before a click. For a moment it stays as it was; that must not pass for the result.</param>
    internal static async Task SettleAsync(PerceptionEngine perception, int? old = null)
    {
        const int titleBarOnly = 8;
        var quiet = TimeSpan.FromMilliseconds(450);
        var since = TimeSpan.Zero;
        var clock = Stopwatch.StartNew();
        int? before = null;
        // A chat that is being written never gets quiet.
        var limit = TimeSpan.FromSeconds(old is null ? 4 : 2.5);
        while (clock.Elapsed < limit)
        {
            var observation = await perception.ObserveAsync(false);
            int? now = ScreenFingerprint.Of(observation);
            Timing.Mark($"look {observation.Elements.Count}");
            bool waitsForChange = now == old && clock.Elapsed < TimeSpan.FromSeconds(1);
            if (now != before) (before, since) = (now, clock.Elapsed);
            else if (!waitsForChange && clock.Elapsed - since >= quiet && observation.Elements.Count > titleBarOnly) return;
            await Task.Delay(60);
        }
    }

    /// <summary>The user wrote in T4 Corpo, so its window is in front, though they usually ask about another one.</summary>
    private async Task<bool> BringForwardAsync()
    {
        if (request.App is { Length: > 0 } app)
        {
            // Only programs by name: a path or an address could start anything.
            if (app.IndexOfAny(['\\', '/', ':', '"', '|', '<', '>', '&']) >= 0) { error = "`app` must be a program's name."; return false; }
            if (IsCallerName(app))
            {
                // Clicking here could answer the approvals T4 Corpo asks of the user.
                if (!showOnly) { error = "T4 Corpo itself can only be shown, with mode show. Its tools change its settings."; return false; }
                if (ForegroundTracker.FrontApp is { } own && IsCaller(own.Pid)) return true;
                if (Desktop.FirstWindow(IsCaller) is { } mine && await WindowActivator.ActivateAsync(mine, TimeSpan.FromSeconds(2), CancellationToken.None)) return true;
                error = "T4 Corpo's window is minimized or closed.";
                return false;
            }
            try
            {
                var opened = await new AppLauncher().OpenAsync(app, _ => throw new OperationCanceledException("needs a confirmation"), CancellationToken.None);
                for (int i = 0; i < 40; i++)
                {
                    if (ForegroundTracker.FrontApp is { } front && !IsCaller(front.Pid)) return true;
                    await Task.Delay(50);
                }
                error = $"{app} did not come to the front ({opened.Message}).";
                return false;
            }
            catch (Exception e) { error = e.Message; return false; }
        }
        if (ForegroundTracker.FrontApp is { } current && !IsCaller(current.Pid)) return true;
        return Desktop.FirstWindow(pid => pid != Environment.ProcessId && !IsCaller(pid)) is { } window
            && await WindowActivator.ActivateAsync(window, TimeSpan.FromSeconds(2), CancellationToken.None);
    }

    private bool IsCallerName(string app)
    {
        static string Plain(string text) => string.Concat(text.Where(char.IsLetterOrDigit)).ToLowerInvariant();
        var name = Plain(app);
        return name is "t4" or "t3code" || name.StartsWith("t4corpo", StringComparison.Ordinal);
    }

    private bool IsCaller(int pid) => request.CallerPids?.Contains(pid) == true;

    public void AgentPhaseChanged(AgentPhase phase) { }
    public void AgentActivity(string? text) { }
    public void AgentSaid(string text) => said.Add(text);
    public void AgentError(string text) => error = text;
    public void AgentMetrics(TurnMetrics metrics) { }
    public void AgentTaskStarted(string instruction) { }
    /// <summary>Only a person answers this, in a window of its own; "No" is the default.</summary>
    public Task<bool> AgentConfirmAsync(string question)
    {
        bool yes = MessageBox.Show(question, "T4 Corpo", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No, MessageBoxOptions.DefaultDesktopOnly) == MessageBoxResult.Yes;
        if (!yes) declined = question;
        return Task.FromResult(yes);
    }
}

/// <summary>Refuses everything but drawing and talking while the task is only to show.</summary>
internal sealed class Limited : IActionExecuting, IActionExecutorDelegate
{
    private readonly IActionExecuting inner;
    private readonly bool showOnly;
    private readonly List<string> refused = [];
    public int Performed { get; private set; }
    public IActionExecutorDelegate? Delegate { get; set; }
    public Limited(IActionExecuting inner, bool showOnly) { (this.inner, this.showOnly) = (inner, showOnly); inner.Delegate = this; }

    public bool IsPaused { get => inner.IsPaused; set => inner.IsPaused = value; }
    public bool IsIdle => inner.IsIdle;
    public int? OpenedAppPid => inner.OpenedAppPid;
    public void Enqueue(AgentAction action)
    {
        if (!showOnly || action is AgentAction.Annotate or AgentAction.ClearAnnotations or AgentAction.Say or AgentAction.Look or AgentAction.Wait or AgentAction.Done) inner.Enqueue(action);
        else if (refused.Count == 0) refused.Add("Only drawing and say work in this task.");
    }
    public Task DrainAsync() => inner.DrainAsync();
    public void CancelAll() => inner.CancelAll();
    public IReadOnlyList<string> TakeFeedback()
    {
        IReadOnlyList<string> all = [.. inner.TakeFeedback(), .. refused];
        refused.Clear();
        return all;
    }
    public void TaskEnded() => inner.TaskEnded();
    public void ExecutorWillPerform(AgentAction action, string description) { Performed++; Timing.Mark("does " + description); Delegate?.ExecutorWillPerform(action, description); }
    public void ExecutorDidFail(AgentAction action, string error) => Delegate?.ExecutorDidFail(action, error);
    public Task<bool> ExecutorNeedsConfirmationAsync(string message) => Delegate?.ExecutorNeedsConfirmationAsync(message) ?? Task.FromResult(false);
    public void ExecutorDidSay(string text) => Delegate?.ExecutorDidSay(text);
}

internal static partial class Desktop
{
    [LibraryImport("user32.dll")] private static partial nint GetTopWindow(nint parent);
    [LibraryImport("user32.dll")] private static partial nint GetWindow(nint window, uint which);
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool IsWindowVisible(nint window);
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool IsIconic(nint window);
    [LibraryImport("user32.dll")] private static partial int GetWindowTextLengthW(nint window);
    [LibraryImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static partial nint GetWindowLong(nint window, int index);
    [LibraryImport("user32.dll")] private static partial uint GetWindowThreadProcessId(nint window, out int pid);
    [LibraryImport("dwmapi.dll")] private static partial int DwmGetWindowAttribute(nint window, int attribute, out int value, int size);

    [LibraryImport("user32.dll")] private static partial nint WindowFromPoint(Pixel p);
    [LibraryImport("user32.dll")] private static partial nint GetAncestor(nint window, uint which);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(nint window, [Out] char[] name, int max);
    [StructLayout(LayoutKind.Sequential)] private readonly record struct Pixel(int X, int Y);

    /// <summary>Whether a point is on this window, or on a menu or dialog of the same program. The taskbar is Explorer's as well, and doesn't count.</summary>
    public static bool IsOver(PointD p, nint window)
    {
        const uint root = 2;
        var hit = GetAncestor(WindowFromPoint(new((int)p.X, (int)p.Y)), root);
        if (hit == 0) return false;
        if (hit == window) return true;
        var name = new char[64];
        if (new string(name, 0, GetClassNameW(hit, name, name.Length)).EndsWith("TrayWnd", StringComparison.Ordinal)) return false;
        GetWindowThreadProcessId(hit, out int one);
        GetWindowThreadProcessId(window, out int other);
        return one == other;
    }

    /// <summary>The frontmost ordinary window of a process that passes, in the order they were last used.</summary>
    public static nint? FirstWindow(Func<int, bool> accept)
    {
        const uint next = 2;
        const int toolWindow = 0x80, cloaked = 14;
        for (var h = GetTopWindow(0); h != 0; h = GetWindow(h, next))
        {
            if (!IsWindowVisible(h) || IsIconic(h) || GetWindowTextLengthW(h) == 0 || ((long)GetWindowLong(h, -20) & toolWindow) != 0) continue;
            if (DwmGetWindowAttribute(h, cloaked, out int hidden, sizeof(int)) == 0 && hidden != 0) continue;
            GetWindowThreadProcessId(h, out int pid);
            if (accept(pid)) return h;
        }
        return null;
    }
}

/// <summary>Passes a session through and adds up what each turn cost.</summary>
internal sealed class Counting : IModelSession
{
    private readonly IModelSession inner;
    public Counting(IModelSession inner, Action<TurnResult> count)
    {
        this.inner = inner;
        bool first = true;
        inner.EventHandler = e => { if (first && e is not ModelEvent.Result) { first = false; Timing.Mark("first event " + e.GetType().Name); } if (e is ModelEvent.Result) { first = true; Timing.Mark("turn over"); } if (e is ModelEvent.Result r) count(r.Turn); EventHandler?.Invoke(e); };
        inner.TerminationHandler = reason => TerminationHandler?.Invoke(reason);
    }
    public Action<ModelEvent>? EventHandler { get; set; }
    public Action<string?>? TerminationHandler { get; set; }
    public bool IsRunning => inner.IsRunning;
    public void Start() => inner.Start();
    public void Send(string text, byte[]? imageJpeg, MessagePriority? priority)
    {
        Timing.Mark("sent");
#if DEBUG
        Console.Error.WriteLine($"SEND {text}\n[image: {imageJpeg?.Length ?? 0}]");
#endif
        inner.Send(text, imageJpeg, priority);
    }
    public void Interrupt() => inner.Interrupt();
    public void Restart(ModelLaunchConfig? config) => inner.Restart(config);
    public void Shutdown() => inner.Shutdown();
    public bool KeepsEarlierScreens => inner.KeepsEarlierScreens;
    public bool AccountMayHaveChanged => inner.AccountMayHaveChanged;
    public bool AccountHasChanged => inner.AccountHasChanged;
}
