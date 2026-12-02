#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RouteProvenance {
    OperationOverride,
    TaskPreference,
    AgentDefault,
    TaskPreferenceFallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct RouteResolution<'a> {
    pub model_ref: Option<&'a str>,
    pub provenance: Option<RouteProvenance>,
}

pub(super) fn resolve_local_model_route<'a, R: AsRef<str>>(
    operation_override: Option<&'a str>,
    task_preference: Option<&'a str>,
    agent_default: Option<&'a str>,
    available_model_refs: &[R],
) -> RouteResolution<'a> {
    let is_available = |candidate: &str| {
        available_model_refs
            .iter()
            .any(|model_ref| model_ref.as_ref() == candidate)
    };

    if let Some(model_ref) = operation_override {
        return if is_available(model_ref) {
            RouteResolution {
                model_ref: Some(model_ref),
                provenance: Some(RouteProvenance::OperationOverride),
            }
        } else {
            RouteResolution {
                model_ref: None,
                provenance: None,
            }
        };
    }

    if let Some(model_ref) = task_preference {
        if is_available(model_ref) {
            return RouteResolution {
                model_ref: Some(model_ref),
                provenance: Some(RouteProvenance::TaskPreference),
            };
        }

        if let Some(model_ref) = agent_default.filter(|model_ref| is_available(model_ref)) {
            return RouteResolution {
                model_ref: Some(model_ref),
                provenance: Some(RouteProvenance::TaskPreferenceFallback),
            };
        }

        return RouteResolution {
            model_ref: None,
            provenance: None,
        };
    }

    agent_default
        .filter(|model_ref| is_available(model_ref))
        .map_or(
            RouteResolution {
                model_ref: None,
                provenance: None,
            },
            |model_ref| RouteResolution {
                model_ref: Some(model_ref),
                provenance: Some(RouteProvenance::AgentDefault),
            },
        )
}

#[cfg(test)]
mod tests {
    use super::{resolve_local_model_route, RouteProvenance};

    #[test]
    fn operation_override_precedes_task_preference_and_agent_default() {
        let available = ["ollama:operation", "ollama:task", "ollama:agent"];

        let route = resolve_local_model_route(
            Some("ollama:operation"),
            Some("ollama:task"),
            Some("ollama:agent"),
            &available,
        );

        assert_eq!(route.model_ref, Some("ollama:operation"));
        assert_eq!(route.provenance, Some(RouteProvenance::OperationOverride));
    }

    #[test]
    fn task_preference_precedes_agent_default() {
        let available = ["ollama:task", "ollama:agent"];

        let route = resolve_local_model_route(
            None,
            Some("ollama:task"),
            Some("ollama:agent"),
            &available,
        );

        assert_eq!(route.model_ref, Some("ollama:task"));
        assert_eq!(route.provenance, Some(RouteProvenance::TaskPreference));
    }

    #[test]
    fn agent_default_is_used_when_no_higher_preference_exists() {
        let available = ["ollama:agent"];

        let route = resolve_local_model_route(None, None, Some("ollama:agent"), &available);

        assert_eq!(route.model_ref, Some("ollama:agent"));
        assert_eq!(route.provenance, Some(RouteProvenance::AgentDefault));
    }

    #[test]
    fn unavailable_operation_override_does_not_fall_back() {
        let available = ["ollama:task", "ollama:agent"];

        let route = resolve_local_model_route(
            Some("ollama:missing"),
            Some("ollama:task"),
            Some("ollama:agent"),
            &available,
        );

        assert_eq!(route.model_ref, None);
        assert_eq!(route.provenance, None);
    }

    #[test]
    fn unavailable_task_preference_falls_back_to_available_agent_default() {
        let available = ["ollama:agent", "ollama:other"];

        let route = resolve_local_model_route(
            None,
            Some("ollama:missing"),
            Some("ollama:agent"),
            &available,
        );

        assert_eq!(route.model_ref, Some("ollama:agent"));
        assert_eq!(route.provenance, Some(RouteProvenance::TaskPreferenceFallback));
    }

    #[test]
    fn unavailable_choices_do_not_select_an_unrelated_available_model() {
        let available = ["ollama:unrelated"];

        let route = resolve_local_model_route(
            None,
            Some("ollama:missing-task"),
            Some("ollama:missing-agent"),
            &available,
        );

        assert_eq!(route.model_ref, None);
        assert_eq!(route.provenance, None);
    }
}
