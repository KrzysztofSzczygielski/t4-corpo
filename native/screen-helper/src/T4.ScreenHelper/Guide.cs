using System.Diagnostics;
using Hyperglide;
using Hyperglide.Bar;
using Hyperglide.Core;
using Hyperglide.Platform;
namespace T4.ScreenHelper;

/// <summary>After the first drawings: keeps them on their controls, counts down, and when the user did the marked step has the model look
/// at the new screen. Between steps the model is not asked, so waiting costs nothing.</summary>
/// <param name="next">One turn of the model. What it said, or null when it failed.</param>
internal sealed class Guide(PerceptionEngine perception, Overlay overlay, UserActivityMonitor activity, GuidePanel panel, Func<int, bool> isCaller,
    Func<bool> closed, Func<Task<string?>> next)
{
    /// <summary>A person who gets lost could click on forever.</summary>
    private const int MaxTurns = 15;
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(150), LookEvery = TimeSpan.FromMilliseconds(500), ChangesLast = TimeSpan.FromSeconds(2),
        FinishStays = TimeSpan.FromSeconds(10);

    private readonly Dictionary<Guid, (string Role, string Label)> marked = [];
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private TimeSpan deadline, changing, looked;
    private PointD? click;
    private RectD frame;
    private bool wanted, finished, settled;
    private int lost, turns;

    public async Task RunAsync(string text, TimeSpan stay)
    {
        activity.OnActed = (kind, at) =>
        {
            changing = clock.Elapsed + ChangesLast;
            if (kind == UserInputKind.Button && !overlay.Hidden && perception.LastObservation is { } o && Desktop.IsOver(at, o.WindowHandle)) click = at;
        };
        panel.NextClicked += () => wanted = true;
        panel.MoreClicked += () => deadline += TimeSpan.FromMinutes(1);
        Begin(text, stay);
        while (!closed() && clock.Elapsed < deadline)
        {
            int left = (int)Math.Ceiling((deadline - clock.Elapsed).TotalSeconds);
            panel.Countdown(left, overlay.HasAnnotations);
            await Task.Delay(Poll);
            if (await DueAsync() && !await AdvanceAsync(stay)) return;
        }
    }

    private void Begin(string text, TimeSpan stay)
    {
        (click, wanted, lost, changing) = (null, false, 0, default);
        deadline = clock.Elapsed + stay;
        marked.Clear();
        if (perception.LastObservation is { } o)
        {
            frame = Native.WindowRect(o.WindowHandle);
            foreach (var (id, drawing) in overlay.Drawings)
                if (o.Elements.FirstOrDefault(e => e.Id == drawing.ElementId) is { } element) marked[id] = (element.Role, element.Label);
        }
        panel.Step(text);
        panel.Present(frame.Center, overlay.Plans.Select(p => p.Bounds));
    }

    /// <summary>Whether the user did the step, or what is drawn no longer fits the screen.</summary>
    private async Task<bool> DueAsync()
    {
        if (wanted) return true;
        if (finished || perception.LastObservation is not { } last) return false;
        if (ForegroundTracker.FrontApp is { } front && front.Pid != last.Pid)
        {
            // A click that opened another program goes on there; otherwise the user only looks at something else.
            if (click is not null && !isCaller(front.Pid)) return true;
            click = null;
            overlay.Hidden = true;
            return false;
        }
        overlay.Hidden = false;
        if (click is { } at)
        {
            click = null;
            Timing.Mark("click seen");
            var hit = overlay.Drawings.Where(d => d.Drawing.Rect is { } r && r.Inset(-4, -4).Contains(at)).Select(d => d.Id).ToArray();
            if (hit.Length > 0)
            {
                await Job.SettleAsync(perception, ScreenFingerprint.Of(last));
                settled = true;
                if (ForegroundTracker.FrontApp is { } now && now.Pid != last.Pid) return !isCaller(now.Pid);
                var there = Places();
                // Another step is still marked on this screen: go on to that one.
                if (!overlay.Drawings.Any(d => !hit.Contains(d.Id) && there.ContainsKey(d.Id))) return true;
                settled = false;
                foreach (var id in hit) overlay.RemoveAnnotation(id);
                deadline = Later(deadline, clock.Elapsed + TimeSpan.FromSeconds(60));
                return false;
            }
        }
        var window = Native.WindowRect(last.WindowHandle);
        if ((clock.Elapsed > changing && window == frame && lost == 0) || clock.Elapsed - looked < LookEvery) return false;
        frame = window;
        await perception.ObserveAsync(false);
        looked = clock.Elapsed;
        var places = Places();
        overlay.Follow(places);
        // Drawings at bare coordinates have nothing to check against.
        lost = marked.Count > 0 && places.Count == 0 ? lost + 1 : 0;
        return lost >= 3;
    }

    private int? Screen() => perception.LastObservation is { } o ? ScreenFingerprint.Of(o) : null;
    private static TimeSpan Later(TimeSpan a, TimeSpan b) => a > b ? a : b;

    /// <summary>Where the marked controls are now, those that are still there.</summary>
    private Dictionary<Guid, RectD> Places()
    {
        var places = new Dictionary<Guid, RectD>();
        if (perception.LastObservation is not { } o) return places;
        foreach (var (id, drawing) in overlay.Drawings)
            if (marked.TryGetValue(id, out var was) && o.Elements.FirstOrDefault(e => e.Id == drawing.ElementId) is { } e && e.Role == was.Role && e.Label == was.Label)
                places[id] = e.Frame;
        return places;
    }

    /// <summary>False when guiding is over.</summary>
    private async Task<bool> AdvanceAsync(TimeSpan stay)
    {
        finished = false;
        if (++turns > MaxTurns) return false;
        // "Next" can be clicked while T4 Corpo or another program is in front.
        if (wanted && perception.LastObservation is { } last && ForegroundTracker.FrontApp is { } front && isCaller(front.Pid) && front.Pid != last.Pid)
            await WindowActivator.ActivateAsync(last.WindowHandle, TimeSpan.FromSeconds(2), CancellationToken.None);
        overlay.ClearAnnotations();
        overlay.Hidden = false;
        panel.Busy(Words.LookingNext);
        if (!settled) await Job.SettleAsync(perception);
        settled = false;
        Timing.Mark("next step asked");
        int? asked = Screen();
        var said = await next();
        if (!closed() && !overlay.HasAnnotations)
        {
            // Nothing marked, and the screen went on changing meanwhile: it was asked too early.
            await Job.SettleAsync(perception);
            if (Screen() != asked) said = await next();
        }
        Timing.Mark("next step drawn");
        if (closed()) return false;
        if (overlay.HasAnnotations) { Begin(said is { Length: > 0 } ? said : Words.Hint, stay); return true; }
        Begin("", said is null ? stay : FinishStays);
        finished = true;
        panel.Finish(said switch { null => Words.NotFound, "" => Words.Finished, _ => said });
        return true;
    }
}
