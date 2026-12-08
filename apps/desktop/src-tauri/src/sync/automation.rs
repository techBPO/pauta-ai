use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::{SearchAccount, SyncClient, SyncError};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationScope {
    pub api_base_url: String,
    pub user_id: String,
    pub workspace_id: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AutomationRequest {
    ListRules {
        cursor: Option<String>,
    },
    ListRuns {
        cursor: Option<String>,
    },
    SaveRule {
        id: Option<String>,
        base_revision: Option<u32>,
        input: Value,
    },
    Review {
        id: String,
    },
    Approve {
        id: String,
        clickup_assignee_id: Option<String>,
    },
}

fn uuid(value: &str) -> Result<Uuid, SyncError> {
    Uuid::parse_str(value).map_err(|_| SyncError::InvalidResponse)
}

fn list_path(endpoint: &str, workspace: Uuid, cursor: Option<String>) -> Result<String, SyncError> {
    let mut path = format!("{endpoint}?workspaceId={workspace}");
    if let Some(cursor) = cursor {
        path.push_str(&format!("&cursor={}", uuid(&cursor)?));
    }
    Ok(path)
}

impl SyncClient {
    /// Operações de automação seguem a conta capturada pelo chamador e o workspace explícito.
    pub fn automation_request(
        &self,
        account: &SearchAccount,
        workspace_id: &str,
        request: AutomationRequest,
    ) -> Result<Value, SyncError> {
        let workspace = uuid(workspace_id)?;
        let (method, path, body) = match request {
            AutomationRequest::ListRules { cursor } => (
                "GET",
                list_path("/v1/automations", workspace, cursor)?,
                None,
            ),
            AutomationRequest::ListRuns { cursor } => (
                "GET",
                list_path("/v1/automation-runs", workspace, cursor)?,
                None,
            ),
            AutomationRequest::SaveRule {
                id,
                base_revision,
                mut input,
            } => {
                let fields = input.as_object_mut().ok_or(SyncError::InvalidResponse)?;
                match (id, base_revision) {
                    (None, None) => {
                        fields.insert("workspaceId".into(), json!(workspace.to_string()));
                        ("POST", "/v1/automations".into(), Some(input))
                    }
                    (Some(id), Some(revision)) => {
                        let id = uuid(&id)?;
                        fields.insert("baseRevision".into(), json!(revision));
                        (
                            "PUT",
                            format!("/v1/automations/{id}?workspaceId={workspace}"),
                            Some(input),
                        )
                    }
                    _ => return Err(SyncError::InvalidResponse),
                }
            }
            AutomationRequest::Review { id } => {
                let id = uuid(&id)?;
                (
                    "GET",
                    format!("/v1/automation-runs/{id}/review?workspaceId={workspace}"),
                    None,
                )
            }
            AutomationRequest::Approve {
                id,
                clickup_assignee_id,
            } => {
                let id = uuid(&id)?;
                let body = match clickup_assignee_id {
                    Some(id) => json!({ "clickupAssigneeId": id }),
                    None => json!({}),
                };
                (
                    "POST",
                    format!("/v1/automation-runs/{id}/approve?workspaceId={workspace}"),
                    Some(body),
                )
            }
        };
        let (status, response, _) =
            self.authed_request_for(method, &path, body.as_ref(), Some(account))?;
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &response));
        }
        serde_json::from_str(&response).map_err(|_| SyncError::InvalidResponse)
    }
}
