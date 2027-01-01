using System.Collections.Concurrent;
using System.Text.Json;

namespace FarzifyCamStudio.Services;

public sealed class SignalMessage
{
    public int Seq { get; set; }
    public string Sender { get; set; } = "";
    public string Target { get; set; } = "";
    public string Type { get; set; } = "";
    public JsonElement Payload { get; set; }
    public double Ts { get; set; }
}

public sealed class SignalingRoom
{
    private readonly object _lock = new();
    private int _seq;
    private readonly Dictionary<string, Queue<SignalMessage>> _queues = new()
    {
        ["studio"] = new Queue<SignalMessage>(),
        ["phone"] = new Queue<SignalMessage>(),
    };
    private readonly Dictionary<string, TaskCompletionSource<bool>> _waiters = new()
    {
        ["studio"] = CreateWaiter(),
        ["phone"] = CreateWaiter(),
    };

    private static TaskCompletionSource<bool> CreateWaiter() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    public SignalMessage Push(string sender, string target, string type, JsonElement payload)
    {
        TaskCompletionSource<bool>? toSignal = null;
        SignalMessage msg;
        lock (_lock)
        {
            _seq++;
            msg = new SignalMessage
            {
                Seq = _seq,
                Sender = sender,
                Target = target,
                Type = type,
                Payload = payload.Clone(),
                Ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0,
            };
            if (_queues.TryGetValue(target, out var q))
            {
                q.Enqueue(msg);
                while (q.Count > 250) q.Dequeue();
                toSignal = _waiters[target];
                _waiters[target] = CreateWaiter();
            }
        }
        toSignal?.TrySetResult(true);
        return msg;
    }

    public int ClearForReconnect(string sender)
    {
        var target = sender == "phone" ? "studio" : "phone";
        lock (_lock)
        {
            _queues["studio"].Clear();
            _queues["phone"].Clear();
        }
        using var doc = JsonDocument.Parse("{\"reason\":\"reconnect\"}");
        return Push(sender, target, "peer_reset", doc.RootElement).Seq;
    }

    public async Task<(List<SignalMessage> Messages, int NextSeq)> PollAsync(
        string client, int since, double timeoutSec, CancellationToken ct)
    {
        Task waiterTask;
        lock (_lock)
        {
            var existing = ReadSinceLocked(client, since);
            if (existing.Count > 0)
                return (existing, existing[^1].Seq);
            if (!_waiters.TryGetValue(client, out var tcs))
                return (new List<SignalMessage>(), since);
            waiterTask = tcs.Task;
        }

        try
        {
            var delay = Task.Delay(TimeSpan.FromSeconds(Math.Clamp(timeoutSec, 0.5, 25.0)), ct);
            await Task.WhenAny(waiterTask, delay);
        }
        catch (OperationCanceledException)
        {
            // Normal disconnect
        }

        lock (_lock)
        {
            var msgs = ReadSinceLocked(client, since);
            int nextSeq = msgs.Count > 0 ? msgs[^1].Seq : since;
            return (msgs, nextSeq);
        }
    }

    public void CancelAllWaiters()
    {
        List<TaskCompletionSource<bool>> toWake;
        lock (_lock)
        {
            toWake = new List<TaskCompletionSource<bool>>(_waiters.Values);
            _waiters["studio"] = CreateWaiter();
            _waiters["phone"] = CreateWaiter();
        }
        foreach (var tcs in toWake)
            tcs.TrySetResult(false);
    }

    private List<SignalMessage> ReadSinceLocked(string client, int since)
    {
        if (!_queues.TryGetValue(client, out var q)) return new List<SignalMessage>();
        var list = new List<SignalMessage>();
        foreach (var m in q)
        {
            if (m.Seq > since) list.Add(m);
        }
        return list;
    }
}

public sealed class SignalingService
{
    private readonly ConcurrentDictionary<string, SignalingRoom> _rooms = new();

    public SignalingRoom GetRoom(string? roomId)
    {
        var clean = string.IsNullOrWhiteSpace(roomId) ? "main" : roomId.Trim();
        if (clean.Length > 32) clean = clean[..32];
        return _rooms.GetOrAdd(clean, _ => new SignalingRoom());
    }

    public void Shutdown()
    {
        foreach (var room in _rooms.Values)
            room.CancelAllWaiters();
    }
}
