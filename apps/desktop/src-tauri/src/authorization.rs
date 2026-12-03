use crate::tools::{ToolPermission, ToolSessionPermission};

pub(crate) struct AuthorizationContext<'a> {
    pub(crate) requester_owner_id: Option<&'a str>,
    pub(crate) requester_agent_id: Option<&'a str>,
    pub(crate) grant_owner_id: Option<&'a str>,
    pub(crate) grant_agent_id: Option<&'a str>,
    pub(crate) tool_id: Option<&'a str>,
    pub(crate) permission: Option<ToolPermission>,
    pub(crate) grant: Option<&'a ToolSessionPermission>,
}

pub(crate) fn allows(context: AuthorizationContext<'_>) -> bool {
    let (
        Some(requester_owner_id),
        Some(requester_agent_id),
        Some(grant_owner_id),
        Some(grant_agent_id),
        Some(tool_id),
        Some(permission),
        Some(grant),
    ) = (
        context.requester_owner_id,
        context.requester_agent_id,
        context.grant_owner_id,
        context.grant_agent_id,
        context.tool_id,
        context.permission,
        context.grant,
    )
    else {
        return false;
    };

    if [
        requester_owner_id,
        requester_agent_id,
        grant_owner_id,
        grant_agent_id,
        tool_id,
        grant.tool_id.as_str(),
    ]
    .iter()
    .any(|value| value.trim().is_empty())
    {
        return false;
    }

    requester_owner_id == grant_owner_id
        && requester_agent_id == grant_agent_id
        && grant.tool_id == tool_id
        && grant.permission == permission
}

#[cfg(test)]
mod tests {
    use super::{allows, AuthorizationContext};
    use crate::tools::{ToolPermission, ToolSessionPermission};

    fn grant() -> ToolSessionPermission {
        ToolSessionPermission {
            tool_id: "workspace.inspect_scope".into(),
            permission: ToolPermission::ExecuteReadOnly,
        }
    }

    fn context<'a>(grant: Option<&'a ToolSessionPermission>) -> AuthorizationContext<'a> {
        AuthorizationContext {
            requester_owner_id: Some("owner-a"),
            requester_agent_id: Some("agent-a"),
            grant_owner_id: Some("owner-a"),
            grant_agent_id: Some("agent-a"),
            tool_id: Some("workspace.inspect_scope"),
            permission: Some(ToolPermission::ExecuteReadOnly),
            grant,
        }
    }

    #[test]
    fn allows_exact_existing_permission_for_same_owner_and_agent() {
        let grant = grant();
        assert!(allows(context(Some(&grant))));
    }

    #[test]
    fn denies_missing_or_invalid_grants() {
        assert!(!allows(context(None)));

        let mut invalid = grant();
        invalid.tool_id.clear();
        assert!(!allows(context(Some(&invalid))));

        let grant = grant();
        let mut invalid_context = context(Some(&grant));
        invalid_context.requester_owner_id = Some(" ");
        assert!(!allows(invalid_context));

        let mut missing_permission = context(Some(&grant));
        missing_permission.permission = None;
        assert!(!allows(missing_permission));

        let mut wrong_tool = context(Some(&grant));
        wrong_tool.tool_id = Some("workspace.organize_files");
        assert!(!allows(wrong_tool));
    }

    #[test]
    fn denies_cross_owner_and_cross_agent_grants() {
        let grant = grant();
        let mut cross_owner = context(Some(&grant));
        cross_owner.grant_owner_id = Some("owner-b");
        assert!(!allows(cross_owner));

        let mut cross_agent = context(Some(&grant));
        cross_agent.grant_agent_id = Some("agent-b");
        assert!(!allows(cross_agent));
    }

    #[test]
    fn denies_permission_mismatch() {
        let grant = grant();
        let mut mismatch = context(Some(&grant));
        mismatch.permission = Some(ToolPermission::Preview);
        assert!(!allows(mismatch));
    }
}
