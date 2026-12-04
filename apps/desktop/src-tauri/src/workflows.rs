use std::collections::{HashMap, HashSet};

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
pub struct WorkflowGraphValidationRequest {
    pub agent_id: String,
    pub graph: Value,
    pub temporary_chat: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGraphStartRequest {
    pub agent_id: String,
    pub idempotency_key: String,
    pub graph: Value,
    pub temporary_chat: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGraphValidation {
    pub valid: bool,
    pub executable: bool,
    pub errors: Vec<WorkflowGraphValidationError>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowGraphValidationError {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edge_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WorkflowGraphOperation {
    Agent {
        id: String,
        prompt: String,
    },
    Retrieve {
        id: String,
        query: String,
    },
    Tool {
        id: String,
        session_id: String,
        tool_id: String,
        input: Value,
    },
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

fn workflow_graph_error(
    code: &str,
    node_id: Option<&str>,
    edge_id: Option<&str>,
) -> WorkflowGraphValidation {
    WorkflowGraphValidation {
        valid: false,
        executable: false,
        errors: vec![WorkflowGraphValidationError {
            code: code.to_owned(),
            node_id: node_id.map(str::to_owned),
            edge_id: edge_id.map(str::to_owned),
        }],
    }
}

fn workflow_graph_object_has_keys(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    required.iter().all(|key| object.contains_key(*key))
        && object.keys().all(|key| {
            required
                .iter()
                .chain(optional.iter())
                .any(|allowed| key == allowed)
        })
}

fn workflow_graph_text(value: Option<&Value>, max_chars: usize) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| {
        !text.trim().is_empty()
            && text.chars().count() <= max_chars
            && !text.chars().any(char::is_control)
    })
}

fn workflow_graph_identifier(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|id| {
        !id.is_empty()
            && id.len() <= 64
            && id
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || "-_:".contains(character))
    })
}

fn workflow_graph_tool_identifier(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|id| {
        !id.is_empty()
            && id.len() <= 96
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id
                .bytes()
                .all(|character| character.is_ascii_alphanumeric() || b"._-:".contains(&character))
    })
}

fn workflow_graph_tool_input_valid(value: &Value) -> bool {
    let Some(kind) = value.get("kind").and_then(Value::as_str) else {
        return false;
    };
    let exact_fields: &[&str] = match kind {
        "workspaceInspect" => &["kind", "relativePaths"],
        "workspaceOrganize" => &["kind", "moves"],
        "calendarList" => &["kind", "date"],
        "calendarCreate" => &["kind", "title", "date", "start", "end"],
        "messagingPreview" | "messagingSend" => &["kind", "recipient", "body"],
        _ => return false,
    };
    if !workflow_graph_object_has_keys(value, exact_fields, &[]) {
        return false;
    }
    let bounded_text = |field: &str, maximum: usize| workflow_graph_text(value.get(field), maximum);
    let fields_valid = match kind {
        "workspaceInspect" => value
            .get("relativePaths")
            .and_then(Value::as_array)
            .is_some_and(|paths| {
                (1..=32).contains(&paths.len())
                    && paths.iter().all(|path| {
                        path.as_str().is_some_and(|text| {
                            !text.is_empty()
                                && text.len() <= 512
                                && !text.chars().any(char::is_control)
                        })
                    })
            }),
        "workspaceOrganize" => value
            .get("moves")
            .and_then(Value::as_array)
            .is_some_and(|moves| {
                (1..=32).contains(&moves.len())
                    && moves.iter().all(|movement| {
                        let optional = movement.get("sourceIdentity").is_none_or(|identity| {
                            identity.as_str().is_some_and(|text| {
                                !text.is_empty()
                                    && text.len() <= 128
                                    && !text.chars().any(char::is_control)
                            })
                        });
                        workflow_graph_object_has_keys(
                            movement,
                            &["from", "to"],
                            &["sourceIdentity"],
                        ) && workflow_graph_text(movement.get("from"), 512)
                            && workflow_graph_text(movement.get("to"), 512)
                            && optional
                    })
            }),
        "calendarList" => bounded_text("date", 32),
        "calendarCreate" => {
            bounded_text("title", 160)
                && bounded_text("date", 32)
                && bounded_text("start", 16)
                && bounded_text("end", 16)
        }
        "messagingPreview" | "messagingSend" => {
            bounded_text("recipient", 160) && bounded_text("body", 2_048)
        }
        _ => false,
    };
    let mut enum_value = value.clone();
    if kind == "workspaceInspect" {
        let Some(object) = enum_value.as_object_mut() else {
            return false;
        };
        let Some(relative_paths) = object.remove("relativePaths") else {
            return false;
        };
        object.insert("relative_paths".into(), relative_paths);
    }
    fields_valid && serde_json::from_value::<crate::tools::ToolActionInput>(enum_value).is_ok()
}

fn workflow_graph_tool_input_matches_id(tool_id: &str, input: &Value) -> bool {
    let kind = input.get("kind").and_then(Value::as_str);
    match tool_id {
        "workspace.inspect_scope" | "workspace.inspect_local" => kind == Some("workspaceInspect"),
        "workspace.organize_files" | "workspace.organize_local" => {
            kind == Some("workspaceOrganize")
        }
        "calendar.list_events" => kind == Some("calendarList"),
        "calendar.create_event" => kind == Some("calendarCreate"),
        "messaging.preview_message" => kind == Some("messagingPreview"),
        "messaging.send_message" => kind == Some("messagingSend"),
        _ => false,
    }
}

fn workflow_graph_node_data_valid(node_type: &str, data: &Value) -> bool {
    match node_type {
        "model" => workflow_graph_object_has_keys(data, &[], &[]),
        "branch" => {
            workflow_graph_object_has_keys(data, &["condition"], &[])
                && workflow_graph_text(data.get("condition"), 512)
        }
        "agent" => {
            workflow_graph_object_has_keys(data, &["prompt"], &[])
                && workflow_graph_text(data.get("prompt"), 4_000)
        }
        "retrieve" => {
            workflow_graph_object_has_keys(data, &["query"], &[])
                && workflow_graph_text(data.get("query"), 256)
        }
        "tool" => {
            let Some(input) = data.get("input") else {
                return false;
            };
            let Some(tool_id) = data.get("toolId").and_then(Value::as_str) else {
                return false;
            };
            let Some(encoded_input) = input
                .as_object()
                .and_then(|_| serde_json::to_vec(input).ok())
            else {
                return false;
            };
            workflow_graph_object_has_keys(data, &["sessionId", "toolId", "input"], &[])
                && workflow_graph_identifier(data.get("sessionId")).is_some()
                && workflow_graph_tool_identifier(data.get("toolId")).is_some()
                && encoded_input.len() <= 8_192
                && workflow_graph_tool_input_valid(input)
                && workflow_graph_tool_input_matches_id(tool_id, input)
        }
        "output" => {
            workflow_graph_object_has_keys(data, &["label"], &[])
                && workflow_graph_text(data.get("label"), 100)
        }
        _ => false,
    }
}

pub fn validate_workflow_graph(value: &Value) -> WorkflowGraphValidation {
    let encoded_len = match serde_json::to_vec(value) {
        Ok(encoded) => encoded.len(),
        Err(_) => return workflow_graph_error("workflow_graph_invalid", None, None),
    };
    if encoded_len > 32_768
        || !workflow_graph_object_has_keys(value, &["schemaVersion", "name", "nodes", "edges"], &[])
        || value.get("schemaVersion").and_then(Value::as_str) != Some("aip.workflow.graph/v1")
        || !workflow_graph_text(value.get("name"), 80)
    {
        return workflow_graph_error("workflow_graph_invalid", None, None);
    }

    let Some(nodes) = value.get("nodes").and_then(Value::as_array) else {
        return workflow_graph_error("workflow_graph_invalid", None, None);
    };
    let Some(edges) = value.get("edges").and_then(Value::as_array) else {
        return workflow_graph_error("workflow_graph_invalid", None, None);
    };
    if !(3..=10).contains(&nodes.len()) || !(2..=18).contains(&edges.len()) {
        return workflow_graph_error("workflow_graph_invalid", None, None);
    }

    let mut node_ids = HashSet::new();
    let mut node_types = HashMap::new();
    for node in nodes {
        if !workflow_graph_object_has_keys(node, &["id", "type", "position", "data"], &[]) {
            return workflow_graph_error("workflow_graph_node_invalid", None, None);
        }
        let Some(id) = workflow_graph_identifier(node.get("id")) else {
            return workflow_graph_error("workflow_graph_node_invalid", None, None);
        };
        if !node_ids.insert(id.to_owned()) {
            return workflow_graph_error("workflow_graph_duplicate_node_id", Some(id), None);
        }
        let Some(node_type) = node.get("type").and_then(Value::as_str) else {
            return workflow_graph_error("workflow_graph_unknown_node", Some(id), None);
        };
        if !matches!(
            node_type,
            "model" | "branch" | "agent" | "retrieve" | "tool" | "output"
        ) {
            return workflow_graph_error("workflow_graph_unknown_node", Some(id), None);
        }
        let position = node.get("position");
        if !position.is_some_and(|position| {
            workflow_graph_object_has_keys(position, &["x", "y"], &[])
                && ["x", "y"].into_iter().all(|coordinate| {
                    position
                        .get(coordinate)
                        .and_then(Value::as_f64)
                        .is_some_and(|number| number.is_finite() && number.abs() <= 100_000.0)
                })
        }) || !workflow_graph_node_data_valid(node_type, &node["data"])
        {
            return workflow_graph_error("workflow_graph_node_invalid", Some(id), None);
        }
        node_types.insert(id.to_owned(), node_type.to_owned());
    }

    let model_ids = node_types
        .iter()
        .filter_map(|(id, node_type)| (node_type == "model").then_some(id.clone()))
        .collect::<Vec<_>>();
    let output_ids = node_types
        .iter()
        .filter_map(|(id, node_type)| (node_type == "output").then_some(id.clone()))
        .collect::<Vec<_>>();
    let operation_count = nodes
        .len()
        .saturating_sub(model_ids.len() + output_ids.len());
    if model_ids.len() != 1 || output_ids.len() != 1 || !(1..=8).contains(&operation_count) {
        return workflow_graph_error("workflow_graph_endpoints_invalid", None, None);
    }

    let mut edge_ids = HashSet::new();
    let mut adjacency: HashMap<String, Vec<String>> = HashMap::new();
    let mut reverse: HashMap<String, Vec<String>> = HashMap::new();
    let mut incoming: HashMap<String, Vec<Option<String>>> = HashMap::new();
    let mut outgoing: HashMap<String, Vec<Option<String>>> = HashMap::new();
    for edge in edges {
        if !workflow_graph_object_has_keys(
            edge,
            &["id", "source", "target"],
            &["sourceHandle", "targetHandle"],
        ) {
            return workflow_graph_error("workflow_graph_edge_invalid", None, None);
        }
        let Some(edge_id) = workflow_graph_identifier(edge.get("id")) else {
            return workflow_graph_error("workflow_graph_edge_invalid", None, None);
        };
        if !edge_ids.insert(edge_id.to_owned()) {
            return workflow_graph_error("workflow_graph_duplicate_edge_id", None, Some(edge_id));
        }
        let Some(source) = workflow_graph_identifier(edge.get("source")) else {
            return workflow_graph_error("workflow_graph_edge_invalid", None, Some(edge_id));
        };
        let Some(target) = workflow_graph_identifier(edge.get("target")) else {
            return workflow_graph_error("workflow_graph_edge_invalid", None, Some(edge_id));
        };
        if source == target || !node_types.contains_key(source) || !node_types.contains_key(target)
        {
            return workflow_graph_error("workflow_graph_dangling_edge", None, Some(edge_id));
        }
        if edge
            .get("targetHandle")
            .is_some_and(|value| !value.is_null())
        {
            return workflow_graph_error("workflow_graph_edge_handle_invalid", None, Some(edge_id));
        }
        let source_handle = match edge.get("sourceHandle") {
            None | Some(Value::Null) => None,
            Some(Value::String(handle)) if matches!(handle.as_str(), "true" | "false") => {
                Some(handle.clone())
            }
            _ => {
                return workflow_graph_error(
                    "workflow_graph_edge_handle_invalid",
                    None,
                    Some(edge_id),
                )
            }
        };
        let source_is_branch = node_types.get(source).is_some_and(|kind| kind == "branch");
        if source_is_branch != source_handle.is_some() {
            return workflow_graph_error("workflow_graph_edge_handle_invalid", None, Some(edge_id));
        }
        adjacency
            .entry(source.to_owned())
            .or_default()
            .push(target.to_owned());
        reverse
            .entry(target.to_owned())
            .or_default()
            .push(source.to_owned());
        outgoing
            .entry(source.to_owned())
            .or_default()
            .push(source_handle.clone());
        incoming
            .entry(target.to_owned())
            .or_default()
            .push(source_handle);
    }

    let branch_ids = node_types
        .iter()
        .filter_map(|(id, node_type)| (node_type == "branch").then_some(id.clone()))
        .collect::<Vec<_>>();
    for branch_id in &branch_ids {
        let branch_handles = outgoing
            .get(branch_id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let true_count = branch_handles
            .iter()
            .filter(|handle| handle.as_deref() == Some("true"))
            .count();
        let false_count = branch_handles
            .iter()
            .filter(|handle| handle.as_deref() == Some("false"))
            .count();
        if branch_handles.len() != 2
            || true_count != 1
            || false_count != 1
            || incoming.get(branch_id).map_or(0, Vec::len) != 1
        {
            return workflow_graph_error(
                "workflow_graph_branch_edges_invalid",
                Some(branch_id),
                None,
            );
        }
    }

    let mut indegree = node_ids
        .iter()
        .map(|id| (id.clone(), incoming.get(id).map_or(0, Vec::len)))
        .collect::<HashMap<_, _>>();
    let mut ready = indegree
        .iter()
        .filter_map(|(id, degree)| (*degree == 0).then_some(id.clone()))
        .collect::<Vec<_>>();
    let mut visited_count = 0;
    while let Some(current) = ready.pop() {
        visited_count += 1;
        for target in adjacency
            .get(&current)
            .map(Vec::as_slice)
            .unwrap_or_default()
        {
            let degree = indegree.get_mut(target).expect("edge target was validated");
            *degree -= 1;
            if *degree == 0 {
                ready.push(target.clone());
            }
        }
    }
    if visited_count != nodes.len() {
        return workflow_graph_error("workflow_graph_cycle", None, None);
    }

    let model_id = &model_ids[0];
    let output_id = &output_ids[0];
    let reachable_from_model = workflow_graph_reachable(model_id, &adjacency);
    let can_reach_output = workflow_graph_reachable(output_id, &reverse);
    if nodes.iter().any(|node| {
        let id = node["id"].as_str().unwrap_or_default();
        !reachable_from_model.contains(id) || !can_reach_output.contains(id)
    }) || incoming
        .get(model_id)
        .is_some_and(|edges| !edges.is_empty())
        || outgoing
            .get(output_id)
            .is_some_and(|edges| !edges.is_empty())
    {
        return workflow_graph_error("workflow_graph_topology_invalid", None, None);
    }

    if !branch_ids.is_empty() {
        return WorkflowGraphValidation {
            valid: true,
            executable: false,
            errors: branch_ids
                .into_iter()
                .map(|node_id| WorkflowGraphValidationError {
                    code: "workflow_graph_branch_unsupported".into(),
                    node_id: Some(node_id),
                    edge_id: None,
                })
                .collect(),
        };
    }

    let is_linear = edges.len() == nodes.len() - 1
        && nodes.iter().all(|node| {
            let id = node["id"].as_str().unwrap_or_default();
            let incoming_count = incoming.get(id).map_or(0, Vec::len);
            let outgoing_count = outgoing.get(id).map_or(0, Vec::len);
            if id == model_id {
                incoming_count == 0 && outgoing_count == 1
            } else if id == output_id {
                incoming_count == 1 && outgoing_count == 0
            } else {
                incoming_count == 1 && outgoing_count == 1
            }
        });
    if is_linear {
        WorkflowGraphValidation {
            valid: true,
            executable: true,
            errors: Vec::new(),
        }
    } else {
        workflow_graph_error("workflow_graph_topology_unsupported", None, None)
    }
}

fn workflow_graph_reachable(
    start: &str,
    adjacency: &HashMap<String, Vec<String>>,
) -> HashSet<String> {
    let mut reached = HashSet::new();
    let mut pending = vec![start.to_owned()];
    while let Some(current) = pending.pop() {
        if !reached.insert(current.clone()) {
            continue;
        }
        pending.extend(adjacency.get(&current).into_iter().flatten().cloned());
    }
    reached
}

pub fn compile_workflow_graph(value: &Value) -> Result<Vec<WorkflowGraphOperation>, &'static str> {
    let validation = validate_workflow_graph(value);
    if !validation.valid {
        return Err("workflow_graph_invalid");
    }
    if !validation.executable {
        return Err("workflow_graph_branch_unsupported");
    }

    let nodes = value["nodes"].as_array().ok_or("workflow_graph_invalid")?;
    let edges = value["edges"].as_array().ok_or("workflow_graph_invalid")?;
    let node_by_id = nodes
        .iter()
        .filter_map(|node| Some((node["id"].as_str()?, node)))
        .collect::<HashMap<_, _>>();
    let model_id = nodes
        .iter()
        .find(|node| node["type"].as_str() == Some("model"))
        .and_then(|node| node["id"].as_str())
        .ok_or("workflow_graph_invalid")?;
    let mut current_id = model_id;
    let mut operations = Vec::new();
    loop {
        let edge = edges
            .iter()
            .find(|edge| edge["source"].as_str() == Some(current_id))
            .ok_or("workflow_graph_topology_invalid")?;
        current_id = edge["target"].as_str().ok_or("workflow_graph_invalid")?;
        let node = node_by_id
            .get(current_id)
            .ok_or("workflow_graph_dangling_edge")?;
        let id = node["id"]
            .as_str()
            .ok_or("workflow_graph_invalid")?
            .to_owned();
        match node["type"].as_str() {
            Some("output") => break,
            Some("agent") => operations.push(WorkflowGraphOperation::Agent {
                id,
                prompt: node["data"]["prompt"]
                    .as_str()
                    .ok_or("workflow_graph_invalid")?
                    .to_owned(),
            }),
            Some("retrieve") => operations.push(WorkflowGraphOperation::Retrieve {
                id,
                query: node["data"]["query"]
                    .as_str()
                    .ok_or("workflow_graph_invalid")?
                    .to_owned(),
            }),
            Some("tool") => operations.push(WorkflowGraphOperation::Tool {
                id,
                session_id: node["data"]["sessionId"]
                    .as_str()
                    .ok_or("workflow_graph_invalid")?
                    .to_owned(),
                tool_id: node["data"]["toolId"]
                    .as_str()
                    .ok_or("workflow_graph_invalid")?
                    .to_owned(),
                input: node["data"]["input"].clone(),
            }),
            _ => return Err("workflow_graph_invalid"),
        }
        if operations.len() > MAX_WORKFLOW_STEPS {
            return Err("workflow_graph_operation_count_invalid");
        }
    }
    Ok(operations)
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

    use super::{compile_workflow_graph, validate_workflow_graph, WorkflowGraphOperation};
    use crate::database::{Database, ASTRA_ID};

    fn linear_graph() -> serde_json::Value {
        json!({
            "schemaVersion": "aip.workflow.graph/v1",
            "name": "Linear example",
            "nodes": [
                { "id": "model", "type": "model", "position": { "x": 40, "y": 60 }, "data": {} },
                { "id": "agent", "type": "agent", "position": { "x": 280, "y": 60 }, "data": { "prompt": "Summarize the request." } },
                { "id": "output", "type": "output", "position": { "x": 520, "y": 60 }, "data": { "label": "Result" } }
            ],
            "edges": [
                { "id": "model-agent", "source": "model", "target": "agent" },
                { "id": "agent-output", "source": "agent", "target": "output" }
            ]
        })
    }

    #[test]
    fn workflow_graph_compiles_supported_linear_steps_without_model_authority() {
        let graph = linear_graph();
        assert_eq!(
            validate_workflow_graph(&graph),
            super::WorkflowGraphValidation {
                valid: true,
                executable: true,
                errors: Vec::new(),
            }
        );
        assert_eq!(
            compile_workflow_graph(&graph).unwrap(),
            vec![WorkflowGraphOperation::Agent {
                id: "agent".into(),
                prompt: "Summarize the request.".into(),
            }]
        );
    }

    #[test]
    fn workflow_graph_rejects_branch_execution() {
        let mut graph = linear_graph();
        graph["nodes"] = json!([
            { "id": "model", "type": "model", "position": { "x": 40, "y": 60 }, "data": {} },
            { "id": "branch", "type": "branch", "position": { "x": 200, "y": 60 }, "data": { "condition": "Future branch" } },
            { "id": "agent", "type": "agent", "position": { "x": 360, "y": 60 }, "data": { "prompt": "Continue" } },
            { "id": "output", "type": "output", "position": { "x": 520, "y": 60 }, "data": { "label": "Result" } }
        ]);
        graph["edges"] = json!([
            { "id": "model-branch", "source": "model", "target": "branch" },
            { "id": "branch-true", "source": "branch", "target": "agent", "sourceHandle": "true" },
            { "id": "branch-false", "source": "branch", "target": "output", "sourceHandle": "false" },
            { "id": "agent-output", "source": "agent", "target": "output" }
        ]);

        assert_eq!(
            validate_workflow_graph(&graph),
            super::WorkflowGraphValidation {
                valid: true,
                executable: false,
                errors: vec![super::WorkflowGraphValidationError {
                    code: "workflow_graph_branch_unsupported".into(),
                    node_id: Some("branch".into()),
                    edge_id: None,
                }],
            }
        );
        assert_eq!(
            compile_workflow_graph(&graph),
            Err("workflow_graph_branch_unsupported")
        );
    }

    #[test]
    fn workflow_graph_rejects_unknown_nodes_cycles_and_model_overrides() {
        let mut unknown = linear_graph();
        unknown["nodes"][1]["type"] = json!("unapproved");
        assert!(!validate_workflow_graph(&unknown).valid);

        let mut cycle = linear_graph();
        cycle["edges"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "id": "output-model", "source": "output", "target": "model" }));
        assert!(!validate_workflow_graph(&cycle).valid);

        let mut override_graph = linear_graph();
        override_graph["nodes"][0]["data"] = json!({ "modelId": "ollama:unselected" });
        assert!(!validate_workflow_graph(&override_graph).valid);
    }

    #[test]
    fn workflow_graph_accepts_current_tool_ids_and_rejects_malformed_input() {
        let mut graph = linear_graph();
        graph["nodes"][1] = json!({
            "id": "agent",
            "type": "tool",
            "position": { "x": 280, "y": 60 },
            "data": {
                "sessionId": "session-1",
                "toolId": "calendar.list_events",
                "input": { "kind": "calendarList", "date": "2026-12-02" }
            }
        });

        assert!(validate_workflow_graph(&graph).valid);
        graph["nodes"][1]["data"]["input"] = json!({
            "kind": "calendarCreate",
            "title": "Fixture event",
            "date": "2026-12-02",
            "start": "10:00",
            "end": "11:00"
        });
        assert!(!validate_workflow_graph(&graph).valid);
        graph["nodes"][1]["data"]["toolId"] = json!("workspace.inspect_scope");
        graph["nodes"][1]["data"]["input"] = json!({
            "kind": "workspaceInspect",
            "relativePaths": ["reports/summary.md"]
        });
        assert!(validate_workflow_graph(&graph).valid);
        graph["nodes"][1]["data"]["input"] = json!({
            "kind": "workspaceInspect",
            "relativePaths": []
        });
        assert!(!super::workflow_graph_tool_input_valid(
            &graph["nodes"][1]["data"]["input"]
        ));
        assert!(!validate_workflow_graph(&graph).valid);
        graph["nodes"][1]["data"]["input"] = json!({});
        assert!(!validate_workflow_graph(&graph).valid);
        assert_eq!(
            compile_workflow_graph(&graph),
            Err("workflow_graph_invalid")
        );
    }

    #[test]
    fn workflow_graph_size_limits_count_serialized_utf8_bytes() {
        let mut tool_graph = linear_graph();
        let moves = (0..5)
            .map(|index| {
                json!({
                    "from": format!("{}-{index}", "界".repeat(500)),
                    "to": format!("{}x-{index}", "界".repeat(500))
                })
            })
            .collect::<Vec<_>>();
        tool_graph["nodes"][1] = json!({
            "id": "tool",
            "type": "tool",
            "position": { "x": 280, "y": 60 },
            "data": {
                "sessionId": "session-1",
                "toolId": "workspace.organize_files",
                "input": { "kind": "workspaceOrganize", "moves": moves }
            }
        });
        let encoded_input = serde_json::to_vec(&tool_graph["nodes"][1]["data"]["input"])
            .expect("tool input serializes");
        assert!(encoded_input.len() > 8_192);
        assert!(!validate_workflow_graph(&tool_graph).valid);

        let mut graph = linear_graph();
        let mut nodes = vec![json!({
            "id": "model",
            "type": "model",
            "position": { "x": 40, "y": 60 },
            "data": {}
        })];
        let mut edges = Vec::new();
        for index in 0..6 {
            let id = format!("agent-{index}");
            let source = if index == 0 {
                "model".to_owned()
            } else {
                format!("agent-{}", index - 1)
            };
            nodes.push(json!({
                "id": id,
                "type": "agent",
                "position": { "x": 280 + index * 240, "y": 60 },
                "data": { "prompt": "界".repeat(4_000) }
            }));
            edges.push(json!({
                "id": format!("edge-{index}"),
                "source": source,
                "target": id
            }));
        }
        nodes.push(json!({
            "id": "output",
            "type": "output",
            "position": { "x": 1_720, "y": 60 },
            "data": { "label": "Result" }
        }));
        edges.push(json!({
            "id": "edge-output",
            "source": "agent-5",
            "target": "output"
        }));
        graph["nodes"] = json!(nodes);
        graph["edges"] = json!(edges);

        let encoded_graph = serde_json::to_vec(&graph).expect("workflow graph serializes");
        assert!(encoded_graph.len() > 32_768);
        assert!(!validate_workflow_graph(&graph).valid);
    }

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
