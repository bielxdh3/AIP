use rusqlite::{params, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::database::{ensure_agent, Database, DatabaseError, OWNER_ID};

const DEFAULT_PAGE_SIZE: usize = 50;
const MAX_PAGE_SIZE: usize = 100;

const TIMELINE_QUERY: &str = r#"
SELECT source_record_type || ':' || source_record_id AS id,
       source_record_type, source_record_id, agent_id, event_type, entity_type, entity_ref,
       source_kind, source_reference, confidence, status, related_event_id, occurred_at, reason,
       payload_json, requested_value, applied_delta, prior_value, resulting_value, terminal_code
FROM (
  SELECT 'cognitive_event' AS source_record_type, id AS source_record_id, agent_id,
         kind AS event_type, 'trait' AS entity_type, trait_key AS entity_ref,
         source_kind, source_reference, confidence, status,
         CASE WHEN rollback_of_event_id IS NULL THEN NULL
              ELSE 'cognitive_event:' || rollback_of_event_id END AS related_event_id,
         created_at AS occurred_at, reason, NULL AS payload_json,
         requested_value, applied_delta, prior_value, resulting_value, terminal_code
  FROM cognitive_events
  WHERE owner_user_id = ?1 AND status IN ('applied', 'rolled_back')

  UNION ALL

  SELECT 'cognitive_core_event' AS source_record_type, id AS source_record_id, agent_id,
         kind AS event_type, subject_type AS entity_type, subject_ref AS entity_ref,
         source_kind, source_reference, confidence, status,
         CASE WHEN related_event_id IS NULL THEN NULL
              ELSE 'cognitive_core_event:' || related_event_id END AS related_event_id,
         created_at AS occurred_at, reason, payload_json,
         NULL AS requested_value, NULL AS applied_delta, NULL AS prior_value,
         NULL AS resulting_value, NULL AS terminal_code
  FROM cognitive_core_events
  WHERE owner_user_id = ?1 AND status IN ('applied', 'superseded', 'rolled_back')
)
WHERE (?2 IS NULL OR agent_id = ?2)
  AND (?3 IS NULL OR event_type = ?3)
  AND (?4 IS NULL OR entity_type = ?4)
  AND (?5 IS NULL OR entity_ref = ?5)
  AND (?6 IS NULL OR confidence >= ?6)
  AND (?7 IS NULL OR confidence <= ?7)
  AND (?8 IS NULL OR occurred_at >= ?8)
  AND (?9 IS NULL OR occurred_at <= ?9)
  AND (?10 IS NULL OR occurred_at < ?10 OR (occurred_at = ?10 AND id < ?11))
ORDER BY occurred_at DESC, id DESC
LIMIT ?12
"#;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineCursor {
    pub occurred_at: i64,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TimelineQuery {
    pub agent_id: Option<String>,
    pub event_type: Option<String>,
    pub entity_type: Option<String>,
    pub entity_ref: Option<String>,
    pub min_confidence: Option<f64>,
    pub max_confidence: Option<f64>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub cursor: Option<TimelineCursor>,
    pub page_size: usize,
}

impl Default for TimelineQuery {
    fn default() -> Self {
        Self {
            agent_id: None,
            event_type: None,
            entity_type: None,
            entity_ref: None,
            min_confidence: None,
            max_confidence: None,
            since: None,
            until: None,
            cursor: None,
            page_size: DEFAULT_PAGE_SIZE,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineAttribution {
    Explicit,
    Inferred,
    Derived,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineProvenance {
    pub source_record_type: String,
    pub source_record_id: String,
    pub source_kind: String,
    pub source_reference: Option<String>,
    pub attribution: TimelineAttribution,
    pub classification: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEntry {
    pub id: String,
    pub agent_id: String,
    pub event_type: String,
    pub entity_type: String,
    pub entity_ref: String,
    pub provenance: TimelineProvenance,
    pub confidence: f64,
    pub status: String,
    pub related_event_id: Option<String>,
    pub occurred_at: i64,
    pub reason: String,
    pub details: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePage {
    pub entries: Vec<TimelineEntry>,
    pub next_cursor: Option<TimelineCursor>,
}

struct RawTimelineEvent {
    id: String,
    source_record_type: String,
    source_record_id: String,
    agent_id: String,
    event_type: String,
    entity_type: String,
    entity_ref: String,
    source_kind: String,
    source_reference: Option<String>,
    confidence: f64,
    status: String,
    related_event_id: Option<String>,
    occurred_at: i64,
    reason: String,
    payload_json: Option<String>,
    requested_value: Option<f64>,
    applied_delta: Option<f64>,
    prior_value: Option<f64>,
    resulting_value: Option<f64>,
    terminal_code: Option<String>,
}

impl Database {
    pub(crate) fn list_timeline(
        &self,
        query: &TimelineQuery,
    ) -> Result<TimelinePage, DatabaseError> {
        validate_query(query)?;
        let connection = self.open()?;
        if let Some(agent_id) = query.agent_id.as_deref() {
            ensure_agent(&connection, agent_id)?;
        }

        let cursor_time = query.cursor.as_ref().map(|cursor| cursor.occurred_at);
        let cursor_id = query.cursor.as_ref().map(|cursor| cursor.id.as_str());
        let limit = i64::try_from(query.page_size + 1).map_err(|_| DatabaseError::InvalidValue)?;
        let mut statement = connection.prepare(TIMELINE_QUERY)?;
        let raw_entries = statement
            .query_map(
                params![
                    OWNER_ID,
                    query.agent_id.as_deref(),
                    query.event_type.as_deref(),
                    query.entity_type.as_deref(),
                    query.entity_ref.as_deref(),
                    query.min_confidence,
                    query.max_confidence,
                    query.since,
                    query.until,
                    cursor_time,
                    cursor_id,
                    limit,
                ],
                map_timeline_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let mut entries = raw_entries
            .into_iter()
            .map(project_event)
            .collect::<Result<Vec<_>, _>>()?;
        let has_more = entries.len() > query.page_size;
        entries.truncate(query.page_size);
        let next_cursor = has_more
            .then(|| {
                entries.last().map(|entry| TimelineCursor {
                    occurred_at: entry.occurred_at,
                    id: entry.id.clone(),
                })
            })
            .flatten();

        Ok(TimelinePage {
            entries,
            next_cursor,
        })
    }
}

fn validate_query(query: &TimelineQuery) -> Result<(), DatabaseError> {
    if query.page_size == 0 || query.page_size > MAX_PAGE_SIZE {
        return Err(DatabaseError::InvalidValue);
    }
    for (value, max_len) in [
        (query.agent_id.as_deref(), 128),
        (query.event_type.as_deref(), 80),
        (query.entity_type.as_deref(), 128),
        (query.entity_ref.as_deref(), 128),
    ] {
        if value.is_some_and(|value| value.trim().is_empty() || value.len() > max_len) {
            return Err(DatabaseError::InvalidValue);
        }
    }
    if query
        .min_confidence
        .is_some_and(|value| !value.is_finite() || !(0.0..=1.0).contains(&value))
        || query
            .max_confidence
            .is_some_and(|value| !value.is_finite() || !(0.0..=1.0).contains(&value))
        || matches!((query.min_confidence, query.max_confidence), (Some(min), Some(max)) if min > max)
        || matches!((query.since, query.until), (Some(since), Some(until)) if since > until)
    {
        return Err(DatabaseError::InvalidValue);
    }
    if let Some(cursor) = &query.cursor {
        let Some((record_type, record_id)) = cursor.id.split_once(':') else {
            return Err(DatabaseError::InvalidValue);
        };
        if !matches!(record_type, "cognitive_event" | "cognitive_core_event")
            || record_id.is_empty()
            || record_id.len() > 128
        {
            return Err(DatabaseError::InvalidValue);
        }
    }
    Ok(())
}

fn map_timeline_row(row: &Row<'_>) -> rusqlite::Result<RawTimelineEvent> {
    Ok(RawTimelineEvent {
        id: row.get(0)?,
        source_record_type: row.get(1)?,
        source_record_id: row.get(2)?,
        agent_id: row.get(3)?,
        event_type: row.get(4)?,
        entity_type: row.get(5)?,
        entity_ref: row.get(6)?,
        source_kind: row.get(7)?,
        source_reference: row.get(8)?,
        confidence: row.get(9)?,
        status: row.get(10)?,
        related_event_id: row.get(11)?,
        occurred_at: row.get(12)?,
        reason: row.get(13)?,
        payload_json: row.get(14)?,
        requested_value: row.get(15)?,
        applied_delta: row.get(16)?,
        prior_value: row.get(17)?,
        resulting_value: row.get(18)?,
        terminal_code: row.get(19)?,
    })
}

fn project_event(raw: RawTimelineEvent) -> Result<TimelineEntry, DatabaseError> {
    let details = if raw.source_record_type == "cognitive_event" {
        json!({
            "requestedValue": raw.requested_value,
            "appliedDelta": raw.applied_delta,
            "priorValue": raw.prior_value,
            "resultingValue": raw.resulting_value,
            "terminalCode": raw.terminal_code,
        })
    } else {
        serde_json::from_str(
            raw.payload_json
                .as_deref()
                .ok_or(DatabaseError::InvalidValue)?,
        )
        .map_err(|_| DatabaseError::InvalidValue)?
    };
    let classification = details
        .get("classification")
        .and_then(Value::as_str)
        .map(str::to_owned);

    Ok(TimelineEntry {
        id: raw.id,
        agent_id: raw.agent_id,
        event_type: raw.event_type,
        entity_type: raw.entity_type,
        entity_ref: raw.entity_ref,
        provenance: TimelineProvenance {
            source_record_type: raw.source_record_type,
            source_record_id: raw.source_record_id,
            attribution: attribution_for(&raw.source_kind),
            source_kind: raw.source_kind,
            source_reference: raw.source_reference,
            classification,
        },
        confidence: raw.confidence,
        status: raw.status,
        related_event_id: raw.related_event_id,
        occurred_at: raw.occurred_at,
        reason: raw.reason,
        details,
    })
}

fn attribution_for(source_kind: &str) -> TimelineAttribution {
    match source_kind {
        "owner" | "owner_testimony" | "owner_correction" | "explicit_owner_statement" => {
            TimelineAttribution::Explicit
        }
        "model_inference" => TimelineAttribution::Inferred,
        "controlled_internal" | "agent_observation" | "tool_result" | "system_state" => {
            TimelineAttribution::Derived
        }
        _ => TimelineAttribution::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    use rusqlite::params;
    use serde_json::{json, Value};
    use uuid::Uuid;

    use super::{TimelineAttribution, TimelineQuery};
    use crate::database::{Database, DatabaseError, ASTRA_ID, LUMA_ID, OWNER_ID};

    struct TestCoreEvent<'a> {
        id: &'a str,
        agent_id: &'a str,
        kind: &'a str,
        subject_type: &'a str,
        subject_ref: &'a str,
        source_kind: &'a str,
        source_reference: Option<&'a str>,
        confidence: f64,
        status: &'a str,
        related_event_id: Option<&'a str>,
        created_at: i64,
        payload: &'a Value,
    }

    fn test_path() -> PathBuf {
        std::env::temp_dir()
            .join(format!("aip-timeline-test-{}", Uuid::now_v7()))
            .join("aip.sqlite3")
    }

    fn cleanup(path: &Path) {
        let _ = fs::remove_dir_all(path.parent().expect("test path should have a parent"));
    }

    fn insert_core_event(database: &Database, event: TestCoreEvent<'_>) {
        database
            .open()
            .unwrap()
            .execute(
                "INSERT INTO cognitive_core_events
                 (id, agent_id, owner_user_id, idempotency_key, kind, subject_type, subject_ref,
                  source_kind, source_reference, reason, confidence, payload_json, status, result_ref,
                  related_event_id, created_at, terminal_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?14, ?15, ?15)",
                params![
                    event.id,
                    event.agent_id,
                    OWNER_ID,
                    format!("timeline-{}", event.id),
                    event.kind,
                    event.subject_type,
                    event.subject_ref,
                    event.source_kind,
                    event.source_reference,
                    "timeline test event",
                    event.confidence,
                    event.payload.to_string(),
                    event.status,
                    event.related_event_id,
                    event.created_at,
                ],
            )
            .unwrap();
    }

    fn insert_trait_event(database: &Database, id: &str, created_at: i64) {
        database
            .open()
            .unwrap()
            .execute(
                "INSERT INTO cognitive_events
                 (id, agent_id, owner_user_id, idempotency_key, kind, trait_key, source_kind,
                  source_reference, reason, confidence, requested_value, applied_delta, prior_value,
                  resulting_value, status, terminal_code, policy_version, schema_version,
                  rollback_of_event_id, created_at, terminal_at)
                 VALUES (?1, ?2, ?3, ?4, 'owner_correction', 'curiosity', 'owner_correction',
                         'owner', 'timeline test correction', 1.0, 0.8, 0.1, 0.7, 0.8,
                         'applied', NULL, 1, 1, NULL, ?5, ?5)",
                params![id, ASTRA_ID, OWNER_ID, format!("timeline-{id}"), created_at],
            )
            .unwrap();
    }

    #[test]
    fn timeline_keeps_superseded_records_and_exposes_provenance_links() {
        let path = test_path();
        let database = Database::initialize(&path).unwrap();
        insert_core_event(
            &database,
            TestCoreEvent {
                id: "opinion-original",
                agent_id: ASTRA_ID,
                kind: "opinion_evidence",
                subject_type: "topic",
                subject_ref: "example-topic",
                source_kind: "model_inference",
                source_reference: Some("message:original"),
                confidence: 0.45,
                status: "superseded",
                related_event_id: None,
                created_at: 100,
                payload: &json!({"classification": "impression", "claimValue": "Original inference"}),
            },
        );
        insert_core_event(
            &database,
            TestCoreEvent {
                id: "opinion-correction",
                agent_id: ASTRA_ID,
                kind: "opinion_evidence",
                subject_type: "topic",
                subject_ref: "example-topic",
                source_kind: "owner_testimony",
                source_reference: Some("owner"),
                confidence: 1.0,
                status: "applied",
                related_event_id: Some("opinion-original"),
                created_at: 200,
                payload: &json!({"classification": "verified_fact", "claimValue": "Owner correction"}),
            },
        );

        let before: i64 = database
            .open()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM cognitive_core_events", [], |row| {
                row.get(0)
            })
            .unwrap();
        let page = database.list_timeline(&TimelineQuery::default()).unwrap();
        let after: i64 = database
            .open()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM cognitive_core_events", [], |row| {
                row.get(0)
            })
            .unwrap();

        assert_eq!(before, 2);
        assert_eq!(after, before);
        assert_eq!(page.entries.len(), 2);
        assert_eq!(
            page.entries[0].id,
            "cognitive_core_event:opinion-correction"
        );
        assert_eq!(
            page.entries[0].provenance.attribution,
            TimelineAttribution::Explicit
        );
        assert_eq!(
            page.entries[0].provenance.source_reference.as_deref(),
            Some("owner")
        );
        assert_eq!(
            page.entries[0].provenance.classification.as_deref(),
            Some("verified_fact")
        );
        assert_eq!(
            page.entries[0].related_event_id.as_deref(),
            Some("cognitive_core_event:opinion-original")
        );
        assert_eq!(page.entries[1].status, "superseded");
        assert_eq!(
            page.entries[1].provenance.attribution,
            TimelineAttribution::Inferred
        );

        drop(database);
        cleanup(&path);
    }

    #[test]
    fn timeline_projects_trait_events_with_their_record_details() {
        let path = test_path();
        let database = Database::initialize(&path).unwrap();
        insert_trait_event(&database, "trait-correction", 300);

        let page = database.list_timeline(&TimelineQuery::default()).unwrap();

        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].id, "cognitive_event:trait-correction");
        assert_eq!(page.entries[0].event_type, "owner_correction");
        assert_eq!(page.entries[0].entity_type, "trait");
        assert_eq!(page.entries[0].entity_ref, "curiosity");
        assert_eq!(
            page.entries[0].provenance.attribution,
            TimelineAttribution::Explicit
        );
        assert_eq!(page.entries[0].details["requestedValue"], 0.8);
        assert_eq!(page.entries[0].details["appliedDelta"], 0.1);
        assert_eq!(page.entries[0].details["priorValue"], 0.7);
        assert_eq!(page.entries[0].details["resultingValue"], 0.8);

        drop(database);
        cleanup(&path);
    }

    #[test]
    fn timeline_filters_before_cursor_pagination() {
        let path = test_path();
        let database = Database::initialize(&path).unwrap();
        for (id, agent_id, kind, subject_type, subject_ref, confidence, created_at) in [
            (
                "event-a1",
                ASTRA_ID,
                "relationship_event",
                "agent",
                "subject-a",
                0.85,
                100,
            ),
            (
                "event-a2",
                LUMA_ID,
                "relationship_event",
                "agent",
                "subject-a",
                0.95,
                110,
            ),
            (
                "event-a3",
                ASTRA_ID,
                "opinion_evidence",
                "topic",
                "subject-a",
                0.90,
                120,
            ),
            (
                "event-a4",
                ASTRA_ID,
                "relationship_event",
                "agent",
                "subject-b",
                0.60,
                100,
            ),
        ] {
            insert_core_event(
                &database,
                TestCoreEvent {
                    id,
                    agent_id,
                    kind,
                    subject_type,
                    subject_ref,
                    source_kind: "owner_testimony",
                    source_reference: Some("owner"),
                    confidence,
                    status: "applied",
                    related_event_id: None,
                    created_at,
                    payload: &json!({"classification": "reported_experience"}),
                },
            );
        }

        let filtered = database
            .list_timeline(&TimelineQuery {
                agent_id: Some(ASTRA_ID.to_owned()),
                event_type: Some("relationship_event".into()),
                entity_type: Some("agent".into()),
                entity_ref: Some("subject-a".into()),
                min_confidence: Some(0.8),
                max_confidence: Some(0.9),
                since: Some(100),
                until: Some(100),
                page_size: 10,
                ..TimelineQuery::default()
            })
            .unwrap();
        assert_eq!(filtered.entries.len(), 1);
        assert_eq!(filtered.entries[0].id, "cognitive_core_event:event-a1");

        let first_page = database
            .list_timeline(&TimelineQuery {
                page_size: 2,
                ..TimelineQuery::default()
            })
            .unwrap();
        assert_eq!(first_page.entries.len(), 2);
        assert!(first_page.next_cursor.is_some());
        let second_page = database
            .list_timeline(&TimelineQuery {
                page_size: 2,
                cursor: first_page.next_cursor.clone(),
                ..TimelineQuery::default()
            })
            .unwrap();
        assert_eq!(second_page.entries.len(), 2);
        assert_eq!(second_page.next_cursor, None);
        assert_eq!(
            first_page
                .entries
                .iter()
                .chain(&second_page.entries)
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            [
                "cognitive_core_event:event-a3",
                "cognitive_core_event:event-a2",
                "cognitive_core_event:event-a4",
                "cognitive_core_event:event-a1",
            ]
        );

        drop(database);
        cleanup(&path);
    }

    #[test]
    fn timeline_rejects_unbounded_or_invalid_filters() {
        let path = test_path();
        let database = Database::initialize(&path).unwrap();

        assert_eq!(
            database
                .list_timeline(&TimelineQuery {
                    page_size: 101,
                    ..TimelineQuery::default()
                })
                .unwrap_err(),
            DatabaseError::InvalidValue
        );
        assert_eq!(
            database
                .list_timeline(&TimelineQuery {
                    min_confidence: Some(f64::NAN),
                    ..TimelineQuery::default()
                })
                .unwrap_err(),
            DatabaseError::InvalidValue
        );
        assert_eq!(
            database
                .list_timeline(&TimelineQuery {
                    since: Some(200),
                    until: Some(100),
                    ..TimelineQuery::default()
                })
                .unwrap_err(),
            DatabaseError::InvalidValue
        );

        drop(database);
        cleanup(&path);
    }
}
