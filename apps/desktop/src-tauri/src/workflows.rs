use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::database::{now_millis, Database, DatabaseError, OWNER_ID};

const MAX_WORKFLOW_STEPS: usize = 8;
const MAX_WORKFLOW_PLAN_BYTES: usize = 8_192;
const MAX_WORKFLOW_CHECKPOINT_BYTES: usize = 32_768;
const MAX_WORKFLOW_RESULT_BYTES: usize = 8_192;
pub const MAX_WORKFLOW_DURATION_MS: i64 = 120_000;
const MAX_WORKFLOW_RUNS: i64 = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStartRequest {
    pub agent_id: String,
    pub idempotency_key: String,
    pub steps: Value,
    pub temporary_chat: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowResumeRequest {
    pub agent_id: String,
    pub run_id: String,
    pub temporary_chat: bool,
    pub checkpoint: Option<Value>,
    pub action_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCancelRequest {
    pub agent_id: String,
    pub run_id: String,
    pub temporary_chat: bool,
    pub checkpoint: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowLaunch {
    pub run_id: String,
    pub status: String,
    pub expires_at: i64,
    pub temporary_chat: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub agent_id: String,
    pub status: String,
    pub steps: Value,
    pub checkpoint: Option<Value>,
    pub revision: i64,
    pub expires_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Database {
    pub fn retrieve_workflow_memories(
        &self,
        agent_id: &str,
        query: &str,
    ) -> Result<Value, DatabaseError> {
        let query = query.trim();
        if query.is_empty() || query.len() > 256 {
            return Err(DatabaseError::Cognitive("workflow_step_invalid"));
        }
        let memories = self.search_memories(agent_id, Some(query), Some("active"), None, None)?;
        let mut items = Vec::new();
        for memory in memories
            .into_iter()
            .filter(|memory| memory.confirmation_status == "confirmed")
            .take(8)
        {
            let candidate = serde_json::json!({
                "id": memory.id,
                "category": memory.category,
                "content": memory.content,
            });
            let mut bounded = items.clone();
            bounded.push(candidate.clone());
            let output = serde_json::json!({
                "items": bounded,
                "source": "confirmed_agent_memory",
                "untrusted": true,
            });
            if serde_json::to_vec(&output)
                .map(|encoded| encoded.len() > MAX_WORKFLOW_RESULT_BYTES)
                .unwrap_or(true)
            {
                break;
            }
            items.push(candidate);
        }
        Ok(serde_json::json!({
            "items": items,
            "source": "confirmed_agent_memory",
            "untrusted": true,
        }))
    }

    pub fn create_workflow_run(
        &self,
        agent_id: &str,
        idempotency_key: &str,
        steps: &Value,
        expires_at: i64,
    ) -> Result<WorkflowRun, DatabaseError> {
        let steps_json = serde_json::to_string(steps)
            .map_err(|_| DatabaseError::Cognitive("workflow_plan_invalid"))?;
        if !valid_identifier(agent_id)
            || !valid_idempotency_key(idempotency_key)
            || !valid_steps(steps, steps_json.len())
            || expires_at <= now_millis()
            || expires_at > now_millis() + MAX_WORKFLOW_DURATION_MS
        {
            return Err(DatabaseError::Cognitive("workflow_request_invalid"));
        }

        let mut connection = self.open()?;
        let transaction = connection.transaction()?;
        ensure_workflows_enabled(&transaction)?;
        let owner_id = transaction
            .query_row(
                "SELECT owner_user_id FROM agents WHERE id = ?1 AND status = 'active'",
                params![agent_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or(DatabaseError::NotFound)?;
        if owner_id != OWNER_ID {
            return Err(DatabaseError::OwnershipMismatch);
        }

        if let Some(existing_id) = transaction
            .query_row(
                "SELECT id FROM workflow_runs
                 WHERE owner_user_id = ?1 AND idempotency_key = ?2",
                params![OWNER_ID, idempotency_key],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            let existing = load_workflow_run_tx(&transaction, &existing_id, agent_id)?;
            if existing.steps != *steps {
                return Err(DatabaseError::Cognitive("idempotency_conflict"));
            }
            transaction.commit()?;
            return Ok(existing);
        }

        let active_count: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM workflow_runs
             WHERE agent_id = ?1 AND status IN ('starting', 'running', 'awaiting_rust', 'awaiting_approval')",
            params![agent_id],
            |row| row.get(0),
        )?;
        if active_count >= MAX_WORKFLOW_RUNS {
            return Err(DatabaseError::Cognitive("workflow_run_limit"));
        }

        let id = Uuid::now_v7().to_string();
        let now = now_millis();
        transaction.execute(
            "INSERT INTO workflow_runs
             (id, agent_id, owner_user_id, idempotency_key, status, steps_json,
              expires_at, revision, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'starting', ?5, ?6, 0, ?7, ?7)",
            params![
                id,
                agent_id,
                OWNER_ID,
                idempotency_key,
                steps_json,
                expires_at,
                now
            ],
        )?;
        let run = load_workflow_run_tx(&transaction, &id, agent_id)?;
        transaction.commit()?;
        Ok(run)
    }

    pub fn save_workflow_checkpoint(
        &self,
        agent_id: &str,
        run_id: &str,
        status: &str,
        checkpoint: &Value,
    ) -> Result<WorkflowRun, DatabaseError> {
        let checkpoint_json = serde_json::to_string(checkpoint)
            .map_err(|_| DatabaseError::Cognitive("workflow_checkpoint_invalid"))?;
        if !valid_identifier(agent_id)
            || !valid_identifier(run_id)
            || !valid_status(status)
            || checkpoint_json.len() > MAX_WORKFLOW_CHECKPOINT_BYTES
            || checkpoint.get("runId").and_then(Value::as_str) != Some(run_id)
            || checkpoint.get("agentId").and_then(Value::as_str) != Some(agent_id)
            || checkpoint.get("temporaryChat").and_then(Value::as_bool) != Some(false)
        {
            return Err(DatabaseError::Cognitive("workflow_checkpoint_invalid"));
        }

        let mut connection = self.open()?;
        let transaction = connection.transaction()?;
        let current = load_workflow_run_tx(&transaction, run_id, agent_id)?;
        ensure_workflows_enabled(&transaction)?;
        if is_terminal(&current.status) {
            if current.status == status && current.checkpoint.as_ref() == Some(checkpoint) {
                transaction.commit()?;
                return Ok(current);
            }
            return Err(DatabaseError::Cognitive("workflow_not_resumable"));
        }
        if current.expires_at <= now_millis() && status != "failed" && status != "cancelled" {
            return Err(DatabaseError::Cognitive("workflow_timeout"));
        }
        if checkpoint.get("status").and_then(Value::as_str) != Some(status)
            || checkpoint.get("steps") != Some(&current.steps)
            || checkpoint.get("expiresAtMs").and_then(Value::as_i64) != Some(current.expires_at)
            || !valid_checkpoint_shape(checkpoint, status)
        {
            return Err(DatabaseError::Cognitive("workflow_checkpoint_invalid"));
        }
        if current.checkpoint.as_ref() == Some(checkpoint) && current.status == status {
            transaction.commit()?;
            return Ok(current);
        }
        if !workflow_transition_allowed(&current.status, status) {
            return Err(DatabaseError::Cognitive("workflow_status_invalid"));
        }

        let sequence: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(sequence), 0) + 1 FROM workflow_checkpoints WHERE run_id = ?1",
            params![run_id],
            |row| row.get(0),
        )?;
        let now = now_millis();
        transaction.execute(
            "INSERT INTO workflow_checkpoints (run_id, sequence, status, checkpoint_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![run_id, sequence, status, checkpoint_json, now],
        )?;
        transaction.execute(
            "UPDATE workflow_runs SET status = ?1, revision = revision + 1, updated_at = ?2
             WHERE id = ?3 AND agent_id = ?4 AND owner_user_id = ?5",
            params![status, now, run_id, agent_id, OWNER_ID],
        )?;
        let run = load_workflow_run_tx(&transaction, run_id, agent_id)?;
        transaction.commit()?;
        Ok(run)
    }

    pub fn workflow_run(&self, agent_id: &str, run_id: &str) -> Result<WorkflowRun, DatabaseError> {
        if !valid_identifier(agent_id) || !valid_identifier(run_id) {
            return Err(DatabaseError::Cognitive("workflow_request_invalid"));
        }
        let connection = self.open()?;
        load_workflow_run_connection(&connection, run_id, agent_id)
    }

    pub fn list_workflow_runs(&self, agent_id: &str) -> Result<Vec<WorkflowRun>, DatabaseError> {
        if !valid_identifier(agent_id) {
            return Err(DatabaseError::Cognitive("workflow_request_invalid"));
        }
        let connection = self.open()?;
        let owner_exists: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM agents WHERE id = ?1 AND owner_user_id = ?2)",
            params![agent_id, OWNER_ID],
            |row| row.get(0),
        )?;
        if !owner_exists {
            return Err(DatabaseError::OwnershipMismatch);
        }
        let mut statement = connection.prepare(
            "SELECT id FROM workflow_runs WHERE agent_id = ?1 AND owner_user_id = ?2
             ORDER BY updated_at DESC, id DESC LIMIT 64",
        )?;
        let ids = statement
            .query_map(params![agent_id, OWNER_ID], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        ids.into_iter()
            .map(|id| load_workflow_run_connection(&connection, &id, agent_id))
            .collect()
    }

    pub fn mark_workflow_status(
        &self,
        agent_id: &str,
        run_id: &str,
        status: &str,
    ) -> Result<(), DatabaseError> {
        if !valid_status(status) || !is_terminal(status) {
            return Err(DatabaseError::Cognitive("workflow_status_invalid"));
        }
        let connection = self.open()?;
        let changed = connection.execute(
            "UPDATE workflow_runs SET status = ?1, revision = revision + 1, updated_at = ?2
             WHERE id = ?3 AND agent_id = ?4 AND owner_user_id = ?5
               AND status IN ('starting', 'running', 'awaiting_rust', 'awaiting_approval')",
            params![status, now_millis(), run_id, agent_id, OWNER_ID],
        )?;
        if changed == 1 {
            Ok(())
        } else {
            Err(DatabaseError::Cognitive("workflow_not_resumable"))
        }
    }

    pub fn cancel_active_workflows(&self) -> Result<(), DatabaseError> {
        let connection = self.open()?;
        connection.execute(
            "UPDATE workflow_runs SET status = 'cancelled', revision = revision + 1, updated_at = ?1
             WHERE status IN ('starting', 'running', 'awaiting_rust', 'awaiting_approval')",
            params![now_millis()],
        )?;
        Ok(())
    }
}

fn ensure_workflows_enabled(transaction: &Transaction<'_>) -> Result<(), DatabaseError> {
    let safe_mode: Option<String> = transaction
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = 'safe_mode'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if safe_mode.as_deref() == Some("true") {
        return Err(DatabaseError::Cognitive("workflow_blocked_safe_mode"));
    }
    Ok(())
}

fn load_workflow_run_tx(
    transaction: &Transaction<'_>,
    run_id: &str,
    agent_id: &str,
) -> Result<WorkflowRun, DatabaseError> {
    load_workflow_run_query(transaction, run_id, agent_id)
}

fn load_workflow_run_connection(
    connection: &rusqlite::Connection,
    run_id: &str,
    agent_id: &str,
) -> Result<WorkflowRun, DatabaseError> {
    load_workflow_run_query(connection, run_id, agent_id)
}

fn load_workflow_run_query(
    connection: &rusqlite::Connection,
    run_id: &str,
    agent_id: &str,
) -> Result<WorkflowRun, DatabaseError> {
    let mut statement = connection.prepare(
        "SELECT status, steps_json, revision, expires_at, created_at, updated_at
         FROM workflow_runs WHERE id = ?1 AND agent_id = ?2 AND owner_user_id = ?3",
    )?;
    let row = statement
        .query_row(params![run_id, agent_id, OWNER_ID], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .optional()?
        .ok_or(DatabaseError::NotFound)?;
    let checkpoint_json: Option<String> = connection
        .query_row(
            "SELECT checkpoint_json FROM workflow_checkpoints
             WHERE run_id = ?1 ORDER BY sequence DESC LIMIT 1",
            params![run_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(WorkflowRun {
        id: run_id.to_owned(),
        agent_id: agent_id.to_owned(),
        status: row.0,
        steps: serde_json::from_str(&row.1)
            .map_err(|_| DatabaseError::Cognitive("persistence_failed"))?,
        checkpoint: checkpoint_json
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|_| DatabaseError::Cognitive("persistence_failed"))?,
        revision: row.2,
        expires_at: row.3,
        created_at: row.4,
        updated_at: row.5,
    })
}

pub fn validate_workflow_plan(value: &Value) -> bool {
    let Ok(encoded) = serde_json::to_vec(value) else {
        return false;
    };
    valid_steps(value, encoded.len())
}

fn valid_steps(value: &Value, encoded_length: usize) -> bool {
    let Some(steps) = value.as_array() else {
        return false;
    };
    (1..=MAX_WORKFLOW_STEPS).contains(&steps.len())
        && encoded_length <= MAX_WORKFLOW_PLAN_BYTES
        && steps.iter().all(|step| {
            step.as_object().is_some_and(|step| {
                step.len() == 3
                    && step
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| id.len() <= 64 && valid_identifier(id))
                    && step
                        .get("kind")
                        .and_then(Value::as_str)
                        .is_some_and(|kind| {
                            matches!(kind, "agent" | "retrieve" | "tool")
                                && step.get("input").is_some_and(|input| {
                                    input.as_object().is_some_and(|input| match kind {
                                        "retrieve" => {
                                            input.get("source").and_then(Value::as_str)
                                                == Some("confirmed_memories")
                                                && input
                                                    .get("query")
                                                    .and_then(Value::as_str)
                                                    .is_some_and(|query| {
                                                        !query.trim().is_empty()
                                                            && query.len() <= 256
                                                    })
                                        }
                                        "tool" => {
                                            input
                                                .get("sessionId")
                                                .and_then(Value::as_str)
                                                .is_some_and(valid_identifier)
                                                && input
                                                    .get("toolId")
                                                    .and_then(Value::as_str)
                                                    .is_some_and(valid_identifier)
                                                && input.get("input").is_some_and(Value::is_object)
                                        }
                                        _ => true,
                                    })
                                })
                        })
            })
        })
}

fn valid_checkpoint_shape(checkpoint: &Value, status: &str) -> bool {
    let Some(steps) = checkpoint.get("steps").and_then(Value::as_array) else {
        return false;
    };
    let Some(cursor) = checkpoint.get("cursor").and_then(Value::as_u64) else {
        return false;
    };
    let Some(results) = checkpoint.get("results").and_then(Value::as_array) else {
        return false;
    };
    if cursor as usize > steps.len()
        || results.len() > steps.len()
        || results.len() != cursor as usize
        || results.iter().enumerate().any(|(index, result)| {
            result.get("stepId").and_then(Value::as_str)
                != steps[index].get("id").and_then(Value::as_str)
                || !result.get("value").is_some_and(Value::is_object)
        })
    {
        return false;
    }
    let pending = checkpoint
        .get("pendingStep")
        .filter(|value| !value.is_null());
    let resume_result = checkpoint
        .get("resumeResult")
        .filter(|value| !value.is_null());
    match status {
        "awaiting_rust" => pending.is_some_and(|pending| {
            pending.get("kind").and_then(Value::as_str) == Some("retrieve")
                && steps.get(cursor as usize) == Some(pending)
        }),
        "awaiting_approval" => pending.is_some_and(|pending| {
            pending.get("kind").and_then(Value::as_str) == Some("tool")
                && steps.get(cursor as usize) == Some(pending)
        }),
        "running" => {
            (pending.is_none() && resume_result.is_none())
                || (pending.is_some_and(|pending| steps.get(cursor as usize) == Some(pending))
                    && resume_result.is_some_and(Value::is_object))
        }
        "completed" => {
            pending.is_none() && resume_result.is_none() && cursor as usize == steps.len()
        }
        _ => pending.is_none() && resume_result.is_none(),
    }
}

fn workflow_transition_allowed(current: &str, next: &str) -> bool {
    match current {
        "starting" => matches!(
            next,
            "running" | "awaiting_rust" | "awaiting_approval" | "failed" | "cancelled"
        ),
        "running" => matches!(
            next,
            "running"
                | "awaiting_rust"
                | "awaiting_approval"
                | "completed"
                | "denied"
                | "failed"
                | "cancelled"
        ),
        "awaiting_rust" => matches!(next, "awaiting_rust" | "running" | "failed" | "cancelled"),
        "awaiting_approval" => matches!(
            next,
            "awaiting_approval" | "running" | "denied" | "failed" | "cancelled"
        ),
        _ => false,
    }
}

fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "_-:.".contains(character))
}

fn valid_idempotency_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "_-:.".contains(character))
}

fn valid_status(value: &str) -> bool {
    matches!(
        value,
        "running"
            | "awaiting_rust"
            | "awaiting_approval"
            | "completed"
            | "denied"
            | "cancelled"
            | "failed"
    )
}

fn is_terminal(value: &str) -> bool {
    matches!(value, "completed" | "denied" | "cancelled" | "failed")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::database::{Database, ASTRA_ID};

    #[test]
    fn workflow_start_can_transition_to_awaiting_approval() {
        assert!(super::workflow_transition_allowed(
            "starting",
            "awaiting_approval"
        ));
    }

    #[test]
    fn workflow_checkpoints_are_run_scoped_idempotent_and_owner_bound() {
        let path =
            std::env::temp_dir().join(format!("aip-workflow-{}.sqlite", uuid::Uuid::now_v7()));
        let database = Database::initialize(&path).expect("database initializes");
        let steps = json!([{ "id": "retrieve", "kind": "retrieve", "input": { "source": "confirmed_memories", "query": "x" } }]);
        let first = database
            .create_workflow_run(
                ASTRA_ID,
                "idem-workflow",
                &steps,
                crate::database::now_millis() + 60_000,
            )
            .expect("run should be created");
        let duplicate = database
            .create_workflow_run(ASTRA_ID, "idem-workflow", &steps, first.expires_at)
            .expect("idempotent retry should return same run");
        assert_eq!(duplicate.id, first.id);

        let checkpoint = json!({
            "runId": first.id,
            "agentId": ASTRA_ID,
            "temporaryChat": false,
            "expiresAtMs": first.expires_at,
            "steps": steps,
            "cursor": 0,
            "results": [],
            "status": "awaiting_rust",
            "pendingStep": { "id": "retrieve", "kind": "retrieve", "input": { "source": "confirmed_memories", "query": "x" } },
            "resumeResult": null,
            "errorCode": null
        });
        let saved = database
            .save_workflow_checkpoint(ASTRA_ID, &first.id, "awaiting_rust", &checkpoint)
            .expect("checkpoint should persist");
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.checkpoint, Some(checkpoint.clone()));
        let repeated = database
            .save_workflow_checkpoint(ASTRA_ID, &first.id, "awaiting_rust", &checkpoint)
            .expect("same checkpoint should be idempotent");
        assert_eq!(repeated.revision, 1);
        assert!(database.workflow_run("another-agent", &first.id).is_err());
        drop(database);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn workflow_retrieval_is_agent_scoped_and_excludes_unconfirmed_memories() {
        let path = std::env::temp_dir().join(format!(
            "aip-workflow-retrieval-{}.sqlite",
            uuid::Uuid::now_v7()
        ));
        let database = Database::initialize(&path).expect("database initializes");
        database
            .create_memory(ASTRA_ID, "fact", "confirmed private clue", true)
            .expect("confirmed memory should be created");
        database
            .create_memory(ASTRA_ID, "fact", "pending private clue", false)
            .expect("pending memory should be created");
        database
            .create_memory(crate::database::LUMA_ID, "fact", "other agent clue", true)
            .expect("other-agent memory should be created");

        let result = database
            .retrieve_workflow_memories(ASTRA_ID, "private clue")
            .expect("retrieval should be scoped and bounded");
        let items = result["items"].as_array().expect("items are returned");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["content"], "confirmed private clue");
        assert_eq!(result["untrusted"], true);
        drop(database);
        let _ = std::fs::remove_file(path);
    }
}
