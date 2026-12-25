using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using Hyperglide;
using Hyperglide.Bar;
namespace T4.ScreenHelper;

/// <summary>What the panel and the drawings say, in the language of Windows.</summary>
internal static class Words
{
    private static readonly bool Polish = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "pl";
    public static string Looking => Polish ? "Patrzę na okno…" : "Looking at the window…";
    public static string LookingNext => Polish ? "Szukam następnego kroku…" : "Finding the next step…";
    public static string Finished => Polish ? "Gotowe." : "Done.";
    public static string NotFound => Polish ? "Nie widzę tu następnego kroku. Przejdź do właściwego miejsca i kliknij Dalej." : "I can't see the next step here. Go to the right place and click Next.";
    public static string Next => Polish ? "Dalej" : "Next";
    public static string NextHelp => Polish ? "Popatrz na okno jeszcze raz i zaznacz następny krok" : "Look at the window again and mark the next step";
    public static string More => "+1 min";
    public static string MoreHelp => Polish ? "Zostaw strzałki o minutę dłużej" : "Keep the arrows a minute longer";
    public static string Close => Polish ? "Zamknij" : "Close";
    public static string Hint => Polish ? "Kliknij zaznaczone miejsce, a pokażę następne." : "Click what is marked and the next step appears.";
    public static string Left(int seconds) => (Polish ? "zniknie za " : "closes in ") + Clock(seconds);
    public static string LeftLong(int seconds) => (Polish ? "Strzałki znikną za " : "Arrows close in ") + Clock(seconds);
    public static string ClosesIn(int seconds) => (Polish ? "Zamknie się za " : "Closes in ") + Clock(seconds);
    private static string Clock(int seconds) => seconds >= 60 ? $"{seconds / 60}:{seconds % 60:00}" : $"{seconds} s";
}

/// <summary>The small window that stays above every program while the user is guided. It never takes the focus from the program they work in.</summary>
internal sealed class GuidePanel : Window
{
    private const double PanelWidth = 320, Gap = 16;
    private readonly nint handle;
    private readonly TextBlock text = Look.Text("", 14, Look.Primary, wrap: true, lineHeight: 20), hint = Look.Text(Words.Hint, 12, Look.Secondary, wrap: true),
        left = Look.Text("", 12, Look.Secondary);
    private readonly BarButton next, more;
    private bool moved;
    private PointD? grabbed;

    public event Action? NextClicked, MoreClicked, CloseClicked;

    public GuidePanel()
    {
        (WindowStyle, ResizeMode, AllowsTransparency, ShowInTaskbar, ShowActivated, Topmost) = (WindowStyle.None, ResizeMode.NoResize, true, false, false, true);
        (Background, Title, WindowStartupLocation, SizeToContent, Width) = (Brushes.Transparent, "T4 Corpo", WindowStartupLocation.Manual, SizeToContent.Height, PanelWidth);
        (Left, Top) = (-32000, -32000);

        next = Action(Words.Next, Words.NextHelp, true, () => NextClicked?.Invoke());
        more = Action(Words.More, Words.MoreHelp, false, () => MoreClicked?.Invoke());
        var close = new BarButton(Look.Icon("\uE711", 10, Look.Primary), () => CloseClicked?.Invoke(), Words.Close, Words.Close, radius: 8, width: 26, height: 26);

        var top = new DockPanel { Margin = new(0, 0, 0, 8) };
        DockPanel.SetDock(close, Dock.Right);
        top.Children.Add(close);
        top.Children.Add(Look.Text("T4 Corpo", 12, Look.Secondary, FontWeights.SemiBold));

        var bottom = new DockPanel { Margin = new(0, 12, 0, 0) };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal };
        more.Margin = new(0, 0, 6, 0);
        buttons.Children.Add(more);
        buttons.Children.Add(next);
        DockPanel.SetDock(buttons, Dock.Right);
        bottom.Children.Add(buttons);
        bottom.Children.Add(left);

        hint.Margin = new(0, 6, 0, 0);
        var all = new StackPanel();
        all.Children.Add(top);
        all.Children.Add(text);
        all.Children.Add(hint);
        all.Children.Add(bottom);
        Content = new Border
        {
            Child = all, Padding = new(14, 10, 14, 12), CornerRadius = new(14), Background = Look.Card(false),
            BorderBrush = Look.Hairline(0.2), BorderThickness = new(1),
        };

        MouseLeftButtonDown += (_, _) => { grabbed = Offset(); CaptureMouse(); };
        MouseMove += (_, _) =>
        {
            if (grabbed is not { } at) return;
            var p = Native.Cursor;
            Native.MoveTo(handle, p.X - at.X, p.Y - at.Y);
            moved = true;
        };
        MouseLeftButtonUp += (_, _) => { grabbed = null; ReleaseMouseCapture(); };

        handle = new WindowInteropHelper(this).EnsureHandle();
        Native.Style(handle, Native.WsExToolWindow | Native.WsExNoActivate, Native.WsExAppWindow);
        Native.ExcludeFromCapture(handle, true);
        HwndSource.FromHwnd(handle)!.AddHook(static (nint _, int message, nint _, nint _, ref bool handled) =>
        {
            const int noActivate = 3;
            if (message != Native.WmMouseActivate) return 0;
            handled = true;
            return noActivate;
        });
    }

    private PointD Offset()
    {
        var (p, r) = (Native.Cursor, Native.WindowRect(handle));
        return new(p.X - r.X, p.Y - r.Y);
    }

    private static BarButton Action(string label, string help, bool primary, Action run) =>
        new(Look.Text(label, 12.5, primary ? Look.OnAccent : Look.Primary, FontWeights.SemiBold), run, label, help, help, radius: 8,
            fill: primary ? Look.AccentFill : Look.Fill(0.1), hoverFill: primary ? Look.AccentFill : Look.Fill(0.18), padding: new(12, 6, 12, 6));

    /// <summary>While the model looks there is nothing to click but Close.</summary>
    public void Busy(string message) => Say(message, false, false);
    public void Step(string message) => Say(message, true, true);
    public void Finish(string message) => Say(message, false, true);

    private void Say(string message, bool showHint, bool ready)
    {
        text.Text = message;
        hint.Visibility = showHint ? Visibility.Visible : Visibility.Collapsed;
        next.IsEnabled = more.IsEnabled = ready;
        if (!ready) left.Text = "";
    }

    public void Countdown(int seconds, bool arrows) => left.Text = arrows ? Words.LeftLong(seconds) : Words.ClosesIn(seconds);

    /// <summary>In a corner of the window's monitor that no drawing uses; once the user moved it, it stays there.</summary>
    public void Present(PointD near, IEnumerable<RectD> drawings)
    {
        if (!IsVisible) { Show(); Native.Style(handle, Native.WsExToolWindow | Native.WsExNoActivate, Native.WsExAppWindow); }
        if (moved) { Native.Raise(handle); return; }
        var monitor = Native.MonitorAt(near);
        // First onto the monitor, so that its scale applies to the size.
        if (Native.MonitorAt(Native.WindowRect(handle).Center) != monitor) Native.MoveTo(handle, monitor.Work.MidX, monitor.Work.MidY);
        UpdateLayout();
        double w = PanelWidth * monitor.Scale, h = Math.Ceiling(ActualHeight * monitor.Scale), gap = Gap * monitor.Scale;
        var area = monitor.Work.Inset(gap, gap);
        RectD At(double x, double y) => new(x, y, w, h);
        RectD[] corners = [At(area.MaxX - w, area.MaxY - h), At(area.MaxX - w, area.MinY + 48 * monitor.Scale), At(area.MinX, area.MaxY - h), At(area.MidX - w / 2, area.MaxY - h)];
        var taken = drawings.ToArray();
        var place = corners.Where(c => !taken.Any(d => d.Intersects(c))).DefaultIfEmpty(corners[0]).First();
        Native.MoveTo(handle, place.X, place.Y);
        Native.Raise(handle);
    }
}
