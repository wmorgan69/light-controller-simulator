public sealed record InstrumentationTrafficRecord(
    string Id,
    DateTimeOffset Timestamp,
    string Source,
    string? ControllerId,
    string Activity,
    string Outcome,
    double? ResponseTimeMs);

public sealed record InstrumentationTrafficSnapshot(
    DateTimeOffset ObservedAt,
    DateTimeOffset CoverageStart,
    IReadOnlyList<InstrumentationTrafficRecord> Records);
