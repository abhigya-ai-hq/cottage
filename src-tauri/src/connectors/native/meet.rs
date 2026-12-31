//! Google Meet, over an OAuth access token.
//!
//! Eighteen actions against the Meet REST API plus a token verification call
//! against Google's OpenID userinfo endpoint. The token is supplied by the app
//! and sent as a bearer credential; nothing here performs an OAuth flow.
//!
//! Every resource name is validated segment by segment before it becomes a URL
//! path, so no caller can supply a URL, a host, or a path that climbs out of
//! its resource. Every request goes through [`MeetApi`] so tests run without a
//! network, and no error carries the token, the headers, or a URL with a query
//! string.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::super::connector::{Connector, ConnectorFuture};
use super::super::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// Base URL for the Google Meet REST API.
const API_ROOT: &str = "https://meet.googleapis.com/v2";
/// OpenID Connect userinfo endpoint used to verify a freshly issued token.
const USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
/// Request timeout for one provider call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Media type requested from and sent to Google APIs.
const ACCEPT_JSON: &str = "application/json";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;
/// Longest resource-name segment accepted in a path.
const MAX_SEGMENT_LEN: usize = 128;
/// Longest page token accepted.
const MAX_PAGE_TOKEN_LEN: usize = 2048;
/// Longest conference filter accepted.
const MAX_FILTER_LEN: usize = 256;
/// Fixed message used for a success response that is not the expected shape.
const MALFORMED_RESPONSE: &str = "malformed provider response";

/// Resource-name shapes: fixed segments in quotes, wildcard segments as `"*"`.
const SPACE_SHAPE: &[&str] = &["spaces", "*"];
const CONFERENCE_RECORD_SHAPE: &[&str] = &["conferenceRecords", "*"];
const PARTICIPANT_SHAPE: &[&str] = &["conferenceRecords", "*", "participants", "*"];
const PARTICIPANT_SESSION_SHAPE: &[&str] = &[
    "conferenceRecords",
    "*",
    "participants",
    "*",
    "participantSessions",
    "*",
];
const RECORDING_SHAPE: &[&str] = &["conferenceRecords", "*", "recordings", "*"];
const TRANSCRIPT_SHAPE: &[&str] = &["conferenceRecords", "*", "transcripts", "*"];
const TRANSCRIPT_ENTRY_SHAPE: &[&str] =
    &["conferenceRecords", "*", "transcripts", "*", "entries", "*"];
const SMART_NOTE_SHAPE: &[&str] = &["conferenceRecords", "*", "smartNotes", "*"];

const ACCESS_TYPES: &[&str] = &["OPEN", "TRUSTED", "RESTRICTED"];
const ENTRY_POINT_ACCESS: &[&str] = &["ALL", "CREATOR_APP_ONLY"];

/// Input fields declared by each action, for the unknown-key check.
const CREATE_SPACE_FIELDS: &[&str] = &["access_type", "entry_point_access"];
const SPACE_FIELDS: &[&str] = &["space_name"];
const UPDATE_SPACE_FIELDS: &[&str] = &["space_name", "access_type", "entry_point_access"];
const CONFERENCE_LIST_FIELDS: &[&str] = &["page_size", "page_token", "filter"];
const CONFERENCE_RECORD_FIELDS: &[&str] = &["conference_record"];
const CONFERENCE_RECORD_PAGE_FIELDS: &[&str] = &["conference_record", "page_size", "page_token"];
const PARTICIPANT_FIELDS: &[&str] = &["participant"];
const PARTICIPANT_PAGE_FIELDS: &[&str] = &["participant", "page_size", "page_token"];
const PARTICIPANT_SESSION_FIELDS: &[&str] = &["participant_session"];
const RECORDING_FIELDS: &[&str] = &["recording"];
const TRANSCRIPT_FIELDS: &[&str] = &["transcript"];
const TRANSCRIPT_PAGE_FIELDS: &[&str] = &["transcript", "page_size", "page_token"];
const TRANSCRIPT_ENTRY_FIELDS: &[&str] = &["transcript_entry"];
const SMART_NOTE_FIELDS: &[&str] = &["smart_note"];

/// A Google Meet connection.
pub struct MeetConnector {
    token: String,
    api: MeetApi,
}

impl MeetConnector {
    /// Builds a connector that talks to the real API.
    pub fn new(token: String) -> Self {
        // The host's one client constructor, so Meet is reached with the same
        // trust decision as every other route: a bare fallback would be back on
        // Android's platform verifier. A build that fails is kept as an error
        // the first call reports, rather than swapped for an unverified client.
        let client = crate::tls::client(REQUEST_TIMEOUT).ok();
        Self {
            token,
            api: MeetApi::Live(client),
        }
    }

    /// Builds a connector over a supplied api, so tests need no network.
    pub fn with_api(token: String, api: MeetApi) -> Self {
        Self { token, api }
    }
}

/// Builds the Google Meet connector.
pub fn connector(token: &str) -> Option<Arc<dyn Connector>> {
    Some(Arc::new(MeetConnector::new(token.to_string())))
}

/// Verifies a Google Meet token and returns the account label.
pub async fn verify(token: &str) -> Result<String, ConnectorError> {
    verify_with(crate::tls::client(REQUEST_TIMEOUT).ok(), token).await
}

/// Performs token verification with the supplied client, or reports a
/// transport failure when no client could be built.
async fn verify_with(
    client: Option<reqwest::Client>,
    token: &str,
) -> Result<String, ConnectorError> {
    let client = client.ok_or_else(transport)?;
    let response = client
        .get(USERINFO_URL)
        .timeout(REQUEST_TIMEOUT)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, ACCEPT_JSON)
        .send()
        .await
        .map_err(|_| transport())?;
    let status = response.status().as_u16();
    let body = response.text().await.map_err(|_| transport())?;
    parse_userinfo(status, &body)
}

impl Connector for MeetConnector {
    fn id(&self) -> &'static str {
        "google_meet"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            action(
                "google_meet_create_space",
                "Create a meeting space with optional access settings.",
                schema(
                    json!({
                        "access_type": access_type_property(),
                        "entry_point_access": entry_point_access_property(),
                    }),
                    &[],
                ),
                ActionEffect::Write,
            ),
            action(
                "google_meet_get_space",
                "Read one meeting space.",
                schema(
                    json!({
                        "space_name": resource_property(
                            "Meeting space resource name, such as `spaces/abc123`.",
                        ),
                    }),
                    &["space_name"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_update_space",
                "Update a meeting space's access settings.",
                schema(
                    json!({
                        "space_name": resource_property(
                            "Meeting space resource name, such as `spaces/abc123`.",
                        ),
                        "access_type": access_type_property(),
                        "entry_point_access": entry_point_access_property(),
                    }),
                    &["space_name"],
                ),
                ActionEffect::Write,
            ),
            action(
                "google_meet_end_active_conference",
                "End the active conference in a meeting space.",
                schema(
                    json!({
                        "space_name": resource_property(
                            "Meeting space resource name, such as `spaces/abc123`.",
                        ),
                    }),
                    &["space_name"],
                ),
                ActionEffect::Write,
            ),
            action(
                "google_meet_list_conference_records",
                "List conference records, newest first.",
                schema(
                    json!({
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                        "filter": filter_property(),
                    }),
                    &[],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_conference_record",
                "Read one conference record.",
                schema(
                    json!({
                        "conference_record": resource_property(
                            "Conference record resource name, such as `conferenceRecords/123`.",
                        ),
                    }),
                    &["conference_record"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_participants",
                "List the participants in a conference record.",
                schema(
                    json!({
                        "conference_record": resource_property(
                            "Conference record resource name, such as `conferenceRecords/123`.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["conference_record"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_participant",
                "Read one participant in a conference record.",
                schema(
                    json!({
                        "participant": resource_property(
                            "Participant resource name under a conference record.",
                        ),
                    }),
                    &["participant"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_participant_sessions",
                "List the sessions of a conference participant.",
                schema(
                    json!({
                        "participant": resource_property(
                            "Participant resource name under a conference record.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["participant"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_participant_session",
                "Read one participant session.",
                schema(
                    json!({
                        "participant_session": resource_property(
                            "Participant session resource name under a participant.",
                        ),
                    }),
                    &["participant_session"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_recordings",
                "List the recordings of a conference record.",
                schema(
                    json!({
                        "conference_record": resource_property(
                            "Conference record resource name, such as `conferenceRecords/123`.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["conference_record"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_recording",
                "Read one recording.",
                schema(
                    json!({
                        "recording": resource_property(
                            "Recording resource name under a conference record.",
                        ),
                    }),
                    &["recording"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_transcripts",
                "List the transcripts of a conference record.",
                schema(
                    json!({
                        "conference_record": resource_property(
                            "Conference record resource name, such as `conferenceRecords/123`.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["conference_record"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_transcript",
                "Read one transcript.",
                schema(
                    json!({
                        "transcript": resource_property(
                            "Transcript resource name under a conference record.",
                        ),
                    }),
                    &["transcript"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_transcript_entries",
                "List the entries of a transcript.",
                schema(
                    json!({
                        "transcript": resource_property(
                            "Transcript resource name under a conference record.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["transcript"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_transcript_entry",
                "Read one transcript entry.",
                schema(
                    json!({
                        "transcript_entry": resource_property(
                            "Transcript entry resource name under a transcript.",
                        ),
                    }),
                    &["transcript_entry"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_list_smart_notes",
                "List the smart notes of a conference record.",
                schema(
                    json!({
                        "conference_record": resource_property(
                            "Conference record resource name, such as `conferenceRecords/123`.",
                        ),
                        "page_size": page_size_property(),
                        "page_token": page_token_property(),
                    }),
                    &["conference_record"],
                ),
                ActionEffect::Read,
            ),
            action(
                "google_meet_get_smart_note",
                "Read one smart note.",
                schema(
                    json!({
                        "smart_note": resource_property(
                            "Smart note resource name under a conference record.",
                        ),
                    }),
                    &["smart_note"],
                ),
                ActionEffect::Read,
            ),
        ]
    }

    fn execute<'a>(
        &'a self,
        _context: &'a ExecCtx,
        action: &'a str,
        input: Value,
    ) -> ConnectorFuture<'a, Result<Value, ConnectorError>> {
        Box::pin(async move {
            let call = plan(action, &input)?;
            self.send(&call).await
        })
    }

    /// Google access tokens are revoked at Google's token endpoint, which
    /// needs the app's client credentials and is not a token-scoped call this
    /// connector can make alone. There is nothing safe to call here, so a
    /// successful local discard is all this can report.
    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

impl MeetConnector {
    /// Performs one validated call.
    async fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        let value = match &self.api {
            MeetApi::Live(Some(client)) => {
                let mut request = client
                    .request(call.method.clone(), format!("{API_ROOT}{}", call.path))
                    .timeout(REQUEST_TIMEOUT)
                    .header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {}", self.token),
                    )
                    .header(reqwest::header::ACCEPT, ACCEPT_JSON);
                if !call.query.is_empty() {
                    request = request.query(&call.query);
                }
                if let Some(body) = &call.body {
                    request = request.json(body);
                }

                // The error is deliberately dropped: its display includes the
                // URL, and a URL here carries the query string.
                let response = request.send().await.map_err(|_| transport())?;
                let status = response.status().as_u16();
                let body = response.text().await.map_err(|_| transport())?;
                interpret(status, &body)?
            }
            // No client was built, so no request can be made. The first call
            // reports a transport failure instead of sending unverified.
            MeetApi::Live(None) => return Err(transport()),
            MeetApi::Fixed(fixed) => fixed.send(call)?,
        };
        map_response(call.response, value)
    }
}

/// Where requests go: the real API, or canned replies for tests.
pub enum MeetApi {
    /// The host's verified client, or why it could not be built.
    Live(Option<reqwest::Client>),
    /// Canned replies, keyed by request line. No network.
    Fixed(FixedApi),
}

impl MeetApi {
    /// Builds a test api from `(request line, status, body)` triples.
    pub fn fixed(replies: Vec<(&str, u16, Value)>) -> Self {
        Self::Fixed(FixedApi {
            replies: replies
                .into_iter()
                .map(|(request_line, status, body)| FixedReply {
                    request_line: request_line.to_string(),
                    status,
                    body,
                })
                .collect(),
            requests: std::sync::Mutex::new(Vec::new()),
        })
    }

    /// The request lines this api received, in order.
    pub fn requests(&self) -> Vec<String> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .iter()
                .map(|request| request.line.clone())
                .collect(),
        }
    }

    /// The request bodies this api received, in order.
    pub fn bodies(&self) -> Vec<Option<Value>> {
        match self {
            Self::Live(_) => Vec::new(),
            Self::Fixed(fixed) => fixed
                .requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .iter()
                .map(|request| request.body.clone())
                .collect(),
        }
    }
}

/// Canned replies and the requests they received.
pub struct FixedApi {
    replies: Vec<FixedReply>,
    requests: std::sync::Mutex<Vec<RecordedRequest>>,
}

struct RecordedRequest {
    line: String,
    body: Option<Value>,
}

struct FixedReply {
    request_line: String,
    status: u16,
    body: Value,
}

impl FixedApi {
    fn send(&self, call: &Call) -> Result<Value, ConnectorError> {
        let line = call.request_line();
        self.requests
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(RecordedRequest {
                line: line.clone(),
                body: call.body.clone(),
            });

        let reply = self
            .replies
            .iter()
            .find(|reply| reply.request_line == line)
            .ok_or_else(|| ConnectorError::Provider {
                status: 0,
                message: "no canned response".to_string(),
            })?;
        interpret(reply.status, &reply.body.to_string())
    }
}

/// One validated request, before it becomes an HTTP request.
struct Call {
    method: reqwest::Method,
    path: String,
    query: Vec<(String, String)>,
    body: Option<Value>,
    response: ResponseKind,
}

impl Call {
    fn get(path: String, response: ResponseKind) -> Self {
        Self {
            method: reqwest::Method::GET,
            path,
            query: Vec::new(),
            body: None,
            response,
        }
    }

    fn query(mut self, query: Vec<(String, String)>) -> Self {
        self.query = query;
        self
    }

    /// The request line, with the query encoded. No credential is part of it.
    fn request_line(&self) -> String {
        let mut line = format!("{} {}", self.method.as_str(), self.path);
        if !self.query.is_empty() {
            let encoded = self
                .query
                .iter()
                .map(|(name, value)| {
                    format!(
                        "{}={}",
                        encode_query_component(name),
                        encode_query_component(value)
                    )
                })
                .collect::<Vec<_>>()
                .join("&");
            line.push('?');
            line.push_str(&encoded);
        }
        line
    }
}

/// How a successful response is trimmed into the returned value.
#[derive(Clone, Copy)]
enum ResponseKind {
    Space,
    EndActiveConference,
    ConferenceRecord,
    ConferenceRecordList,
    Participant,
    ParticipantList,
    ParticipantSession,
    ParticipantSessionList,
    Recording,
    RecordingList,
    Transcript,
    TranscriptList,
    TranscriptEntry,
    TranscriptEntryList,
    SmartNote,
    SmartNoteList,
}

/// Builds one action with its effect.
fn action(
    name: &str,
    description: &str,
    input_schema: Value,
    effect: ActionEffect,
) -> ConnectorAction {
    ConnectorAction {
        name: name.to_string(),
        description: description.to_string(),
        input_schema,
        effect,
    }
}

/// Builds an object schema that rejects undeclared properties.
fn schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false,
    })
}

fn resource_property(description: &str) -> Value {
    json!({
        "type": "string",
        "minLength": 1,
        "description": description,
    })
}

fn access_type_property() -> Value {
    json!({
        "type": "string",
        "enum": ACCESS_TYPES,
        "description": "New meeting space access type.",
    })
}

fn entry_point_access_property() -> Value {
    json!({
        "type": "string",
        "enum": ENTRY_POINT_ACCESS,
        "description": "Who can join through the meeting entry point.",
    })
}

fn page_size_property() -> Value {
    json!({
        "type": "integer",
        "minimum": 1,
        "maximum": 100,
        "default": 25,
        "description": "Results per page, 1 to 100; the provider default is 25.",
    })
}

fn page_token_property() -> Value {
    json!({
        "type": "string",
        "minLength": 1,
        "maxLength": MAX_PAGE_TOKEN_LEN,
        "description": "Page token returned by a previous list call.",
    })
}

fn filter_property() -> Value {
    json!({
        "type": "string",
        "minLength": 1,
        "maxLength": MAX_FILTER_LEN,
        "description": "Conference filter, for example `space.name = \"spaces/abc\"`.",
    })
}

/// Validates the input and maps an action to its request.
fn plan(action: &str, input: &Value) -> Result<Call, ConnectorError> {
    let input = input
        .as_object()
        .ok_or_else(|| ConnectorError::InvalidInput("input must be a JSON object".to_string()))?;

    match action {
        "google_meet_create_space" => {
            reject_unknown(input, CREATE_SPACE_FIELDS)?;
            let access_type = optional_enum(input, "access_type", ACCESS_TYPES)?;
            let entry_point_access =
                optional_enum(input, "entry_point_access", ENTRY_POINT_ACCESS)?;
            let mut config = Map::new();
            if let Some(value) = access_type {
                config.insert("accessType".to_string(), json!(value));
            }
            if let Some(value) = entry_point_access {
                config.insert("entryPointAccess".to_string(), json!(value));
            }
            // With no config keys the API expects an empty object, not an
            // empty `config` member.
            let body = if config.is_empty() {
                json!({})
            } else {
                json!({ "config": Value::Object(config) })
            };
            Ok(Call {
                method: reqwest::Method::POST,
                path: "/spaces".to_string(),
                query: Vec::new(),
                body: Some(body),
                response: ResponseKind::Space,
            })
        }
        "google_meet_get_space" => {
            reject_unknown(input, SPACE_FIELDS)?;
            let space_name = resource_name(input, "space_name", SPACE_SHAPE)?;
            Ok(Call::get(format!("/{space_name}"), ResponseKind::Space))
        }
        "google_meet_update_space" => {
            reject_unknown(input, UPDATE_SPACE_FIELDS)?;
            let space_name = resource_name(input, "space_name", SPACE_SHAPE)?;
            let access_type = optional_enum(input, "access_type", ACCESS_TYPES)?;
            let entry_point_access =
                optional_enum(input, "entry_point_access", ENTRY_POINT_ACCESS)?;
            if access_type.is_none() && entry_point_access.is_none() {
                return Err(ConnectorError::InvalidInput(
                    "at least one of `access_type` or `entry_point_access` is required".to_string(),
                ));
            }
            let mut config = Map::new();
            let mut mask = Vec::new();
            if let Some(value) = access_type {
                config.insert("accessType".to_string(), json!(value));
                mask.push("config.accessType");
            }
            if let Some(value) = entry_point_access {
                config.insert("entryPointAccess".to_string(), json!(value));
                mask.push("config.entryPointAccess");
            }
            Ok(Call {
                method: reqwest::Method::PATCH,
                path: format!("/{space_name}"),
                query: vec![("updateMask".to_string(), mask.join(","))],
                body: Some(json!({ "config": Value::Object(config) })),
                response: ResponseKind::Space,
            })
        }
        "google_meet_end_active_conference" => {
            reject_unknown(input, SPACE_FIELDS)?;
            let space_name = resource_name(input, "space_name", SPACE_SHAPE)?;
            Ok(Call {
                method: reqwest::Method::POST,
                path: format!("/{space_name}:endActiveConference"),
                query: Vec::new(),
                body: Some(json!({})),
                response: ResponseKind::EndActiveConference,
            })
        }
        "google_meet_list_conference_records" => {
            reject_unknown(input, CONFERENCE_LIST_FIELDS)?;
            let mut query = pagination_query(input)?;
            if let Some(filter) = optional_filter(input)? {
                query.push(("filter".to_string(), filter));
            }
            Ok(Call::get(
                "/conferenceRecords".to_string(),
                ResponseKind::ConferenceRecordList,
            )
            .query(query))
        }
        "google_meet_get_conference_record" => {
            reject_unknown(input, CONFERENCE_RECORD_FIELDS)?;
            let record = resource_name(input, "conference_record", CONFERENCE_RECORD_SHAPE)?;
            Ok(Call::get(
                format!("/{record}"),
                ResponseKind::ConferenceRecord,
            ))
        }
        "google_meet_list_participants" => {
            reject_unknown(input, CONFERENCE_RECORD_PAGE_FIELDS)?;
            let record = resource_name(input, "conference_record", CONFERENCE_RECORD_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(Call::get(
                format!("/{record}/participants"),
                ResponseKind::ParticipantList,
            )
            .query(query))
        }
        "google_meet_get_participant" => {
            reject_unknown(input, PARTICIPANT_FIELDS)?;
            let participant = resource_name(input, "participant", PARTICIPANT_SHAPE)?;
            Ok(Call::get(
                format!("/{participant}"),
                ResponseKind::Participant,
            ))
        }
        "google_meet_list_participant_sessions" => {
            reject_unknown(input, PARTICIPANT_PAGE_FIELDS)?;
            let participant = resource_name(input, "participant", PARTICIPANT_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(Call::get(
                format!("/{participant}/participantSessions"),
                ResponseKind::ParticipantSessionList,
            )
            .query(query))
        }
        "google_meet_get_participant_session" => {
            reject_unknown(input, PARTICIPANT_SESSION_FIELDS)?;
            let session = resource_name(input, "participant_session", PARTICIPANT_SESSION_SHAPE)?;
            Ok(Call::get(
                format!("/{session}"),
                ResponseKind::ParticipantSession,
            ))
        }
        "google_meet_list_recordings" => {
            reject_unknown(input, CONFERENCE_RECORD_PAGE_FIELDS)?;
            let record = resource_name(input, "conference_record", CONFERENCE_RECORD_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(
                Call::get(format!("/{record}/recordings"), ResponseKind::RecordingList)
                    .query(query),
            )
        }
        "google_meet_get_recording" => {
            reject_unknown(input, RECORDING_FIELDS)?;
            let recording = resource_name(input, "recording", RECORDING_SHAPE)?;
            Ok(Call::get(format!("/{recording}"), ResponseKind::Recording))
        }
        "google_meet_list_transcripts" => {
            reject_unknown(input, CONFERENCE_RECORD_PAGE_FIELDS)?;
            let record = resource_name(input, "conference_record", CONFERENCE_RECORD_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(Call::get(
                format!("/{record}/transcripts"),
                ResponseKind::TranscriptList,
            )
            .query(query))
        }
        "google_meet_get_transcript" => {
            reject_unknown(input, TRANSCRIPT_FIELDS)?;
            let transcript = resource_name(input, "transcript", TRANSCRIPT_SHAPE)?;
            Ok(Call::get(
                format!("/{transcript}"),
                ResponseKind::Transcript,
            ))
        }
        "google_meet_list_transcript_entries" => {
            reject_unknown(input, TRANSCRIPT_PAGE_FIELDS)?;
            let transcript = resource_name(input, "transcript", TRANSCRIPT_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(Call::get(
                format!("/{transcript}/entries"),
                ResponseKind::TranscriptEntryList,
            )
            .query(query))
        }
        "google_meet_get_transcript_entry" => {
            reject_unknown(input, TRANSCRIPT_ENTRY_FIELDS)?;
            let entry = resource_name(input, "transcript_entry", TRANSCRIPT_ENTRY_SHAPE)?;
            Ok(Call::get(
                format!("/{entry}"),
                ResponseKind::TranscriptEntry,
            ))
        }
        "google_meet_list_smart_notes" => {
            reject_unknown(input, CONFERENCE_RECORD_PAGE_FIELDS)?;
            let record = resource_name(input, "conference_record", CONFERENCE_RECORD_SHAPE)?;
            let query = pagination_query(input)?;
            Ok(
                Call::get(format!("/{record}/smartNotes"), ResponseKind::SmartNoteList)
                    .query(query),
            )
        }
        "google_meet_get_smart_note" => {
            reject_unknown(input, SMART_NOTE_FIELDS)?;
            let note = resource_name(input, "smart_note", SMART_NOTE_SHAPE)?;
            Ok(Call::get(format!("/{note}"), ResponseKind::SmartNote))
        }
        other => Err(ConnectorError::NotAllowed(other.to_string())),
    }
}

/// Rejects a field the action does not declare.
fn reject_unknown(input: &Map<String, Value>, declared: &[&str]) -> Result<(), ConnectorError> {
    for field in input.keys() {
        if !declared.contains(&field.as_str()) {
            return Err(invalid(field, "is not a declared property"));
        }
    }
    Ok(())
}

/// Reads a required string field.
fn required_string<'a>(
    input: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a str, ConnectorError> {
    match input.get(field) {
        None => Err(invalid(field, "is required")),
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Reads a required string that must match one validated resource-name shape.
fn resource_name(
    input: &Map<String, Value>,
    field: &str,
    shape: &[&str],
) -> Result<String, ConnectorError> {
    let value = required_string(input, field)?;
    if !matches_resource(value, shape) {
        return Err(invalid(field, "is not a valid Google Meet resource name"));
    }
    Ok(value.to_string())
}

/// Whether a value is exactly one fixed prefix followed by safe segments.
fn matches_resource(value: &str, shape: &[&str]) -> bool {
    if value.len() > shape.len() * (MAX_SEGMENT_LEN + 1) {
        return false;
    }
    let segments: Vec<&str> = value.split('/').collect();
    if segments.len() != shape.len() {
        return false;
    }
    segments.iter().zip(shape).all(|(segment, expected)| {
        if *expected == "*" {
            valid_segment(segment)
        } else {
            segment == expected
        }
    })
}

/// One resource-name segment: 1 to 128 ASCII letters, digits, `_`, or `-`.
fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= MAX_SEGMENT_LEN
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Reads an optional enum field, returning the canonical provider spelling.
fn optional_enum(
    input: &Map<String, Value>,
    field: &str,
    allowed: &[&'static str],
) -> Result<Option<&'static str>, ConnectorError> {
    match input.get(field) {
        None => Ok(None),
        Some(Value::String(value)) => allowed
            .iter()
            .copied()
            .find(|candidate| *candidate == value)
            .map(Some)
            .ok_or_else(|| invalid(field, "has an unsupported value")),
        Some(_) => Err(invalid(field, "must be a string")),
    }
}

/// Reads the optional page size, bounded to the provider's 1..=100 range.
fn optional_page_size(input: &Map<String, Value>) -> Result<Option<u64>, ConnectorError> {
    match input.get("page_size") {
        None => Ok(None),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(value) if (1..=100).contains(&value) => Ok(Some(value)),
            _ => Err(invalid("page_size", "must be an integer between 1 and 100")),
        },
        Some(_) => Err(invalid("page_size", "must be an integer between 1 and 100")),
    }
}

/// Reads the optional page token, restricted to safe query characters.
fn optional_page_token(input: &Map<String, Value>) -> Result<Option<String>, ConnectorError> {
    let token = match input.get("page_token") {
        None => return Ok(None),
        Some(Value::String(value)) => value,
        Some(_) => return Err(invalid("page_token", "must be a string")),
    };
    if token.is_empty() {
        return Err(invalid("page_token", "must not be empty"));
    }
    if token.len() > MAX_PAGE_TOKEN_LEN {
        return Err(invalid(
            "page_token",
            &format!("is longer than {MAX_PAGE_TOKEN_LEN} bytes"),
        ));
    }
    if !token
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'-'))
    {
        return Err(invalid(
            "page_token",
            "contains a character that is not allowed in a page token",
        ));
    }
    Ok(Some(token.clone()))
}

/// Builds the shared `pageSize` and `pageToken` query, only for provided keys.
fn pagination_query(input: &Map<String, Value>) -> Result<Vec<(String, String)>, ConnectorError> {
    let mut query = Vec::new();
    if let Some(page_size) = optional_page_size(input)? {
        query.push(("pageSize".to_string(), page_size.to_string()));
    }
    if let Some(page_token) = optional_page_token(input)? {
        query.push(("pageToken".to_string(), page_token));
    }
    Ok(query)
}

/// Reads and validates the optional conference list filter.
fn optional_filter(input: &Map<String, Value>) -> Result<Option<String>, ConnectorError> {
    let filter = match input.get("filter") {
        None => return Ok(None),
        Some(Value::String(value)) => value,
        Some(_) => return Err(invalid("filter", "must be a string")),
    };
    if filter.is_empty() {
        return Err(invalid("filter", "must not be empty"));
    }
    if filter.len() > MAX_FILTER_LEN {
        return Err(invalid(
            "filter",
            &format!("is longer than {MAX_FILTER_LEN} bytes"),
        ));
    }
    if !supported_filter(filter) {
        return Err(invalid(
            "filter",
            "is not a supported Google Meet conference filter",
        ));
    }
    Ok(Some(filter.clone()))
}

/// Whether a filter uses only the documented Meet conference filter clauses.
///
/// The provider accepts EBNF filters, but only four fields can be filtered and
/// a caller has no reason to pass anything else. Accepting the documented
/// clauses keeps unsupported fields and arbitrary expressions out of the query.
fn supported_filter(filter: &str) -> bool {
    let mut parser = FilterParser {
        input: filter,
        position: 0,
    };
    parser.parse().is_ok()
}

struct FilterParser<'a> {
    input: &'a str,
    position: usize,
}

impl<'a> FilterParser<'a> {
    fn peek(&self) -> Option<u8> {
        self.input.as_bytes().get(self.position).copied()
    }

    fn skip_spaces(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t')) {
            self.position += 1;
        }
    }

    fn eat(&mut self, token: &str) -> bool {
        if self.input[self.position..].starts_with(token) {
            self.position += token.len();
            true
        } else {
            false
        }
    }

    fn eat_keyword(&mut self, keyword: &str) -> bool {
        let rest = &self.input[self.position..];
        if !rest.starts_with(keyword) {
            return false;
        }
        let after = rest.as_bytes().get(keyword.len()).copied();
        if matches!(after, Some(byte) if byte.is_ascii_alphanumeric() || byte == b'_') {
            return false;
        }
        self.position += keyword.len();
        true
    }

    fn parse(&mut self) -> Result<(), ()> {
        self.skip_spaces();
        self.parse_clause()?;
        loop {
            let before = self.position;
            self.skip_spaces();
            if self.position == self.input.len() {
                return Ok(());
            }
            if !self.eat_keyword("AND") {
                self.position = before;
                return Err(());
            }
            self.skip_spaces();
            self.parse_clause()?;
        }
    }

    fn parse_clause(&mut self) -> Result<(), ()> {
        self.skip_spaces();
        if self.eat("space.name") {
            self.skip_spaces();
            if !self.eat("=") {
                return Err(());
            }
            self.skip_spaces();
            let raw = self.parse_quoted()?;
            if !matches_resource(raw, SPACE_SHAPE) {
                return Err(());
            }
            return Ok(());
        }
        if self.eat("space.meeting_code") {
            self.skip_spaces();
            if !self.eat("=") {
                return Err(());
            }
            self.skip_spaces();
            let raw = self.parse_quoted()?;
            if !valid_segment(raw) {
                return Err(());
            }
            return Ok(());
        }
        if !self.eat("start_time") && !self.eat("end_time") {
            return Err(());
        }
        self.skip_spaces();
        if self.eat(">=") || self.eat("<=") || self.eat(">") || self.eat("<") || self.eat("=") {
            self.skip_spaces();
            let raw = self.parse_quoted()?;
            if !valid_timestamp(raw) {
                return Err(());
            }
            return Ok(());
        }
        if !self.eat_keyword("IS") {
            return Err(());
        }
        self.skip_spaces();
        if self.eat_keyword("NOT") {
            self.skip_spaces();
        }
        if !self.eat_keyword("NULL") {
            return Err(());
        }
        Ok(())
    }

    fn parse_quoted(&mut self) -> Result<&'a str, ()> {
        if self.peek() != Some(b'"') {
            return Err(());
        }
        self.position += 1;
        let start = self.position;
        while let Some(byte) = self.peek() {
            match byte {
                b'"' => {
                    let value = &self.input[start..self.position];
                    self.position += 1;
                    return Ok(value);
                }
                b'\\' => return Err(()),
                byte if !(0x20..=0x7e).contains(&byte) => return Err(()),
                _ => self.position += 1,
            }
        }
        Err(())
    }
}

/// Whether a quoted value is an RFC 3339 timestamp ending in `Z` or an offset.
fn valid_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    for (index, expected) in [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')] {
        if bytes[index] != expected {
            return false;
        }
    }
    for index in [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18] {
        if !bytes[index].is_ascii_digit() {
            return false;
        }
    }
    let number = |start: usize, len: usize| -> u32 {
        value[start..start + len].parse::<u32>().unwrap_or(u32::MAX)
    };
    let month = number(5, 2);
    let day = number(8, 2);
    let hour = number(11, 2);
    let minute = number(14, 2);
    let second = number(17, 2);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return false;
    }
    let mut rest = &bytes[19..];
    if rest.first() == Some(&b'.') {
        rest = &rest[1..];
        let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
        if digits == 0 || digits > 9 {
            return false;
        }
        rest = &rest[digits..];
    }
    if rest == b"Z" {
        return true;
    }
    rest.len() == 6
        && matches!(rest[0], b'+' | b'-')
        && rest[3] == b':'
        && rest[1].is_ascii_digit()
        && rest[2].is_ascii_digit()
        && rest[4].is_ascii_digit()
        && rest[5].is_ascii_digit()
        && std::str::from_utf8(&rest[1..3])
            .ok()
            .and_then(|hours| hours.parse::<u32>().ok())
            .is_some_and(|hours| hours <= 23)
        && std::str::from_utf8(&rest[4..6])
            .ok()
            .and_then(|minutes| minutes.parse::<u32>().ok())
            .is_some_and(|minutes| minutes <= 59)
}

fn invalid(field: &str, reason: &str) -> ConnectorError {
    ConnectorError::InvalidInput(format!("`{field}` {reason}"))
}

fn transport() -> ConnectorError {
    ConnectorError::Transport("network".to_string())
}

/// Percent-encodes one query component, leaving the unreserved set intact.
fn encode_query_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// Turns one provider response into a value or an error.
fn interpret(status: u16, body: &str) -> Result<Value, ConnectorError> {
    if (200..300).contains(&status) {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return Ok(json!({}));
        }
        return serde_json::from_str(trimmed).map_err(|_| malformed(status));
    }
    Err(provider_error(status, body))
}

fn malformed(status: u16) -> ConnectorError {
    ConnectorError::Provider {
        status,
        message: MALFORMED_RESPONSE.to_string(),
    }
}

/// Maps a failed status to the error the caller sees.
///
/// Only Google's own error message is kept from the body, so a response can
/// never echo a credential through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    if status == 401 {
        return ConnectorError::AuthExpired;
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .or_else(|| value.get("error").and_then(Value::as_str))
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map(|message| truncate(message.trim(), MAX_ERROR_MESSAGE))
        })
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "request failed".to_string());
    ConnectorError::Provider { status, message }
}

/// Shortens a message without splitting a character.
fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

/// Keeps only useful provider fields that are present and non-null.
fn project(value: &Value, fields: &[&str]) -> Result<Value, ConnectorError> {
    let source = value.as_object().ok_or_else(|| malformed(200))?;
    let mut output = Map::new();
    for field in fields {
        if let Some(field_value) = source.get(*field) {
            if !field_value.is_null() {
                output.insert((*field).to_string(), field_value.clone());
            }
        }
    }
    Ok(Value::Object(output))
}

/// Maps one successful provider value into the trimmed result for the action.
fn map_response(kind: ResponseKind, value: Value) -> Result<Value, ConnectorError> {
    match kind {
        ResponseKind::Space => project(
            &value,
            &[
                "name",
                "meetingUri",
                "meetingCode",
                "joinUri",
                "activeConference",
                "config",
            ],
        ),
        ResponseKind::EndActiveConference => Ok(json!({ "ended": true })),
        ResponseKind::ConferenceRecord => project(
            &value,
            &["name", "space", "startTime", "endTime", "expireTime"],
        ),
        ResponseKind::ConferenceRecordList => list_projection(
            &value,
            "conferenceRecords",
            &["name", "space", "startTime", "endTime", "expireTime"],
        ),
        ResponseKind::Participant => project(
            &value,
            &[
                "name",
                "earliestStartTime",
                "latestEndTime",
                "signedinUser",
                "anonymousUser",
                "phoneUser",
            ],
        ),
        ResponseKind::ParticipantList => list_projection(
            &value,
            "participants",
            &[
                "name",
                "earliestStartTime",
                "latestEndTime",
                "signedinUser",
                "anonymousUser",
                "phoneUser",
            ],
        ),
        ResponseKind::ParticipantSession => project(&value, &["name", "startTime", "endTime"]),
        ResponseKind::ParticipantSessionList => list_projection(
            &value,
            "participantSessions",
            &["name", "startTime", "endTime"],
        ),
        ResponseKind::Recording => project(
            &value,
            &["name", "state", "startTime", "endTime", "driveDestination"],
        ),
        ResponseKind::RecordingList => list_projection(
            &value,
            "recordings",
            &["name", "state", "startTime", "endTime", "driveDestination"],
        ),
        ResponseKind::Transcript => project(
            &value,
            &["name", "state", "startTime", "endTime", "docsDestination"],
        ),
        ResponseKind::TranscriptList => list_projection(
            &value,
            "transcripts",
            &["name", "state", "startTime", "endTime", "docsDestination"],
        ),
        ResponseKind::TranscriptEntry => project(
            &value,
            &[
                "name",
                "participant",
                "text",
                "languageCode",
                "startTime",
                "endTime",
            ],
        ),
        ResponseKind::TranscriptEntryList => list_projection(
            &value,
            "entries",
            &[
                "name",
                "participant",
                "text",
                "languageCode",
                "startTime",
                "endTime",
            ],
        ),
        ResponseKind::SmartNote => project(
            &value,
            &["name", "state", "startTime", "endTime", "docsDestination"],
        ),
        ResponseKind::SmartNoteList => list_projection(
            &value,
            "smartNotes",
            &["name", "state", "startTime", "endTime", "docsDestination"],
        ),
    }
}

/// Maps a list response, always returning the list key plus `nextPageToken`
/// when the provider supplies one.
fn list_projection(
    value: &Value,
    list_key: &str,
    fields: &[&str],
) -> Result<Value, ConnectorError> {
    let source = value.as_object().ok_or_else(|| malformed(200))?;
    let items = match source.get(list_key) {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| project(item, fields))
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err(malformed(200)),
    };
    let mut output = Map::new();
    output.insert(list_key.to_string(), Value::Array(items));
    if let Some(token) = source.get("nextPageToken") {
        if !token.is_null() {
            match token {
                Value::String(_) => {
                    output.insert("nextPageToken".to_string(), token.clone());
                }
                _ => return Err(malformed(200)),
            }
        }
    }
    Ok(Value::Object(output))
}

/// Parses a userinfo response into the account label shown after connecting.
fn parse_userinfo(status: u16, body: &str) -> Result<String, ConnectorError> {
    if !(200..300).contains(&status) {
        return Err(provider_error(status, body));
    }
    let value: Value = serde_json::from_str(body).map_err(|_| malformed(status))?;
    account_label(&value).ok_or_else(|| ConnectorError::Provider {
        status,
        message: "provider response has no account label".to_string(),
    })
}

/// Picks the first nonempty label in the order email, name, sub.
fn account_label(value: &Value) -> Option<String> {
    let object = value.as_object()?;
    for field in ["email", "name", "sub"] {
        if let Some(label) = object
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|label| !label.is_empty())
        {
            return Some(label.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "ya29_test_token_value";

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    fn connector_with(replies: Vec<(&str, u16, Value)>) -> MeetConnector {
        MeetConnector::with_api(TOKEN.to_string(), MeetApi::fixed(replies))
    }

    fn space_body(name: &str) -> Value {
        json!({
            "name": name,
            "meetingUri": "https://meet.google.com/abc-mnop-xyz",
            "meetingCode": "abc-mnop-xyz",
            "joinUri": "https://meet.google.com/abc-mnop-xyz?authuser=0",
            "activeConference": {"conferenceRecord": "conferenceRecords/r1"},
            "config": {"accessType": "TRUSTED", "entryPointAccess": "CREATOR_APP_ONLY"},
            "unused": "drop",
        })
    }

    fn space_expected(name: &str) -> Value {
        json!({
            "name": name,
            "meetingUri": "https://meet.google.com/abc-mnop-xyz",
            "meetingCode": "abc-mnop-xyz",
            "joinUri": "https://meet.google.com/abc-mnop-xyz?authuser=0",
            "activeConference": {"conferenceRecord": "conferenceRecords/r1"},
            "config": {"accessType": "TRUSTED", "entryPointAccess": "CREATOR_APP_ONLY"},
        })
    }

    #[test]
    fn connector_has_the_google_meet_id_and_a_constructor() {
        assert!(super::connector(TOKEN).is_some());
        assert_eq!(connector_with(Vec::new()).id(), "google_meet");
    }

    #[test]
    fn exposes_all_eighteen_actions_with_effects_and_closed_schemas() {
        let connector = connector_with(Vec::new());
        let actions = connector.actions();
        let names: Vec<String> = actions.iter().map(|action| action.name.clone()).collect();

        assert_eq!(
            names,
            vec![
                "google_meet_create_space",
                "google_meet_get_space",
                "google_meet_update_space",
                "google_meet_end_active_conference",
                "google_meet_list_conference_records",
                "google_meet_get_conference_record",
                "google_meet_list_participants",
                "google_meet_get_participant",
                "google_meet_list_participant_sessions",
                "google_meet_get_participant_session",
                "google_meet_list_recordings",
                "google_meet_get_recording",
                "google_meet_list_transcripts",
                "google_meet_get_transcript",
                "google_meet_list_transcript_entries",
                "google_meet_get_transcript_entry",
                "google_meet_list_smart_notes",
                "google_meet_get_smart_note",
            ]
        );

        let expected: [(&str, ActionEffect, &[&str]); 18] = [
            ("google_meet_create_space", ActionEffect::Write, &[]),
            ("google_meet_get_space", ActionEffect::Read, &["space_name"]),
            (
                "google_meet_update_space",
                ActionEffect::Write,
                &["space_name"],
            ),
            (
                "google_meet_end_active_conference",
                ActionEffect::Write,
                &["space_name"],
            ),
            (
                "google_meet_list_conference_records",
                ActionEffect::Read,
                &[],
            ),
            (
                "google_meet_get_conference_record",
                ActionEffect::Read,
                &["conference_record"],
            ),
            (
                "google_meet_list_participants",
                ActionEffect::Read,
                &["conference_record"],
            ),
            (
                "google_meet_get_participant",
                ActionEffect::Read,
                &["participant"],
            ),
            (
                "google_meet_list_participant_sessions",
                ActionEffect::Read,
                &["participant"],
            ),
            (
                "google_meet_get_participant_session",
                ActionEffect::Read,
                &["participant_session"],
            ),
            (
                "google_meet_list_recordings",
                ActionEffect::Read,
                &["conference_record"],
            ),
            (
                "google_meet_get_recording",
                ActionEffect::Read,
                &["recording"],
            ),
            (
                "google_meet_list_transcripts",
                ActionEffect::Read,
                &["conference_record"],
            ),
            (
                "google_meet_get_transcript",
                ActionEffect::Read,
                &["transcript"],
            ),
            (
                "google_meet_list_transcript_entries",
                ActionEffect::Read,
                &["transcript"],
            ),
            (
                "google_meet_get_transcript_entry",
                ActionEffect::Read,
                &["transcript_entry"],
            ),
            (
                "google_meet_list_smart_notes",
                ActionEffect::Read,
                &["conference_record"],
            ),
            (
                "google_meet_get_smart_note",
                ActionEffect::Read,
                &["smart_note"],
            ),
        ];

        for (name, effect, required) in expected {
            let action = actions
                .iter()
                .find(|action| action.name == name)
                .unwrap_or_else(|| panic!("`{name}` missing"));

            assert_eq!(action.effect, effect, "{name}");
            assert!(!action.description.is_empty(), "{name}");
            assert!(!action.description.contains('\n'), "{name}");
            assert_eq!(action.input_schema["type"], json!("object"), "{name}");
            assert!(action.input_schema["properties"].is_object(), "{name}");
            assert_eq!(
                action.input_schema["additionalProperties"],
                json!(false),
                "{name}"
            );
            let declared: Vec<&str> = action.input_schema["required"]
                .as_array()
                .unwrap_or_else(|| panic!("`{name}` has no required list"))
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert_eq!(declared, required, "{name}");
        }

        let create = actions
            .iter()
            .find(|action| action.name == "google_meet_create_space")
            .expect("create action");
        assert_eq!(
            create.input_schema["properties"]["access_type"]["enum"],
            json!(["OPEN", "TRUSTED", "RESTRICTED"])
        );
        assert_eq!(
            create.input_schema["properties"]["entry_point_access"]["enum"],
            json!(["ALL", "CREATOR_APP_ONLY"])
        );
        let list = actions
            .iter()
            .find(|action| action.name == "google_meet_list_conference_records")
            .expect("list action");
        assert_eq!(
            list.input_schema["properties"]["page_size"]["minimum"],
            json!(1)
        );
        assert_eq!(
            list.input_schema["properties"]["page_size"]["maximum"],
            json!(100)
        );
    }

    #[tokio::test]
    async fn each_action_sends_its_request_and_maps_the_response() {
        let cases: [(&str, Value, &str, Option<Value>, Value, Value); 18] = [
            (
                "google_meet_create_space",
                json!({"access_type": "TRUSTED", "entry_point_access": "CREATOR_APP_ONLY"}),
                "POST /spaces",
                Some(json!({
                    "config": {
                        "accessType": "TRUSTED",
                        "entryPointAccess": "CREATOR_APP_ONLY",
                    }
                })),
                space_body("spaces/abc123"),
                space_expected("spaces/abc123"),
            ),
            (
                "google_meet_get_space",
                json!({"space_name": "spaces/abc123"}),
                "GET /spaces/abc123",
                None,
                json!({
                    "name": "spaces/abc123",
                    "meetingCode": "abc-mnop-xyz",
                    "unused": true,
                }),
                json!({"name": "spaces/abc123", "meetingCode": "abc-mnop-xyz"}),
            ),
            (
                "google_meet_update_space",
                json!({
                    "space_name": "spaces/abc123",
                    "access_type": "RESTRICTED",
                    "entry_point_access": "ALL",
                }),
                "PATCH /spaces/abc123?updateMask=config.accessType%2Cconfig.entryPointAccess",
                Some(json!({
                    "config": {
                        "accessType": "RESTRICTED",
                        "entryPointAccess": "ALL",
                    }
                })),
                json!({
                    "name": "spaces/abc123",
                    "meetingUri": "https://meet.google.com/abc-mnop-xyz",
                    "config": {"accessType": "RESTRICTED", "entryPointAccess": "ALL"},
                    "unused": true,
                }),
                json!({
                    "name": "spaces/abc123",
                    "meetingUri": "https://meet.google.com/abc-mnop-xyz",
                    "config": {"accessType": "RESTRICTED", "entryPointAccess": "ALL"},
                }),
            ),
            (
                "google_meet_end_active_conference",
                json!({"space_name": "spaces/abc123"}),
                "POST /spaces/abc123:endActiveConference",
                Some(json!({})),
                json!({}),
                json!({"ended": true}),
            ),
            (
                "google_meet_list_conference_records",
                json!({
                    "page_size": 2,
                    "page_token": "tok-1",
                    "filter": "space.name = \"spaces/abc123\"",
                }),
                "GET /conferenceRecords?pageSize=2&pageToken=tok-1&filter=space.name%20%3D%20%22spaces%2Fabc123%22",
                None,
                json!({
                    "conferenceRecords": [{
                        "name": "conferenceRecords/r1",
                        "space": "spaces/abc123",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T01:00:00Z",
                        "expireTime": "2024-02-01T00:00:00Z",
                        "unused": true,
                    }],
                    "nextPageToken": "next-1",
                    "unused": true,
                }),
                json!({
                    "conferenceRecords": [{
                        "name": "conferenceRecords/r1",
                        "space": "spaces/abc123",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T01:00:00Z",
                        "expireTime": "2024-02-01T00:00:00Z",
                    }],
                    "nextPageToken": "next-1",
                }),
            ),
            (
                "google_meet_get_conference_record",
                json!({"conference_record": "conferenceRecords/r1"}),
                "GET /conferenceRecords/r1",
                None,
                json!({
                    "name": "conferenceRecords/r1",
                    "space": "spaces/abc123",
                    "startTime": "2024-01-01T00:00:00Z",
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1",
                    "space": "spaces/abc123",
                    "startTime": "2024-01-01T00:00:00Z",
                }),
            ),
            (
                "google_meet_list_participants",
                json!({
                    "conference_record": "conferenceRecords/r1",
                    "page_size": 10,
                    "page_token": "p2",
                }),
                "GET /conferenceRecords/r1/participants?pageSize=10&pageToken=p2",
                None,
                json!({
                    "participants": [
                        {
                            "name": "conferenceRecords/r1/participants/p1",
                            "earliestStartTime": "2024-01-01T00:00:00Z",
                            "latestEndTime": "2024-01-01T00:30:00Z",
                            "signedinUser": {"user": "users/u1", "displayName": "Ada"},
                            "unused": true,
                        },
                        {
                            "name": "conferenceRecords/r1/participants/p2",
                            "latestEndTime": "2024-01-01T00:40:00Z",
                            "anonymousUser": {"displayName": "Guest"},
                            "phoneUser": {"displayName": "Caller"},
                        },
                    ],
                    "nextPageToken": "n2",
                    "unused": true,
                }),
                json!({
                    "participants": [
                        {
                            "name": "conferenceRecords/r1/participants/p1",
                            "earliestStartTime": "2024-01-01T00:00:00Z",
                            "latestEndTime": "2024-01-01T00:30:00Z",
                            "signedinUser": {"user": "users/u1", "displayName": "Ada"},
                        },
                        {
                            "name": "conferenceRecords/r1/participants/p2",
                            "latestEndTime": "2024-01-01T00:40:00Z",
                            "anonymousUser": {"displayName": "Guest"},
                            "phoneUser": {"displayName": "Caller"},
                        },
                    ],
                    "nextPageToken": "n2",
                }),
            ),
            (
                "google_meet_get_participant",
                json!({"participant": "conferenceRecords/r1/participants/p1"}),
                "GET /conferenceRecords/r1/participants/p1",
                None,
                json!({
                    "name": "conferenceRecords/r1/participants/p1",
                    "earliestStartTime": "2024-01-01T00:00:00Z",
                    "latestEndTime": "2024-01-01T00:30:00Z",
                    "signedinUser": {"user": "users/u1"},
                    "anonymousUser": {"displayName": "Guest"},
                    "phoneUser": {"displayName": "Caller"},
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/participants/p1",
                    "earliestStartTime": "2024-01-01T00:00:00Z",
                    "latestEndTime": "2024-01-01T00:30:00Z",
                    "signedinUser": {"user": "users/u1"},
                    "anonymousUser": {"displayName": "Guest"},
                    "phoneUser": {"displayName": "Caller"},
                }),
            ),
            (
                "google_meet_list_participant_sessions",
                json!({
                    "participant": "conferenceRecords/r1/participants/p1",
                    "page_size": 5,
                }),
                "GET /conferenceRecords/r1/participants/p1/participantSessions?pageSize=5",
                None,
                json!({
                    "participantSessions": [{
                        "name": "conferenceRecords/r1/participants/p1/participantSessions/s1",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "unused": true,
                    }],
                    "nextPageToken": "more",
                }),
                json!({
                    "participantSessions": [{
                        "name": "conferenceRecords/r1/participants/p1/participantSessions/s1",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                    }],
                    "nextPageToken": "more",
                }),
            ),
            (
                "google_meet_get_participant_session",
                json!({
                    "participant_session":
                        "conferenceRecords/r1/participants/p1/participantSessions/s1",
                }),
                "GET /conferenceRecords/r1/participants/p1/participantSessions/s1",
                None,
                json!({
                    "name": "conferenceRecords/r1/participants/p1/participantSessions/s1",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/participants/p1/participantSessions/s1",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                }),
            ),
            (
                "google_meet_list_recordings",
                json!({"conference_record": "conferenceRecords/r1"}),
                "GET /conferenceRecords/r1/recordings",
                None,
                json!({
                    "recordings": [{
                        "name": "conferenceRecords/r1/recordings/rec1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "driveDestination": {
                            "exportUri": "https://drive.google.com/file/d/x",
                            "driveId": "drive-1",
                        },
                        "unused": true,
                    }],
                    "nextPageToken": "next",
                }),
                json!({
                    "recordings": [{
                        "name": "conferenceRecords/r1/recordings/rec1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "driveDestination": {
                            "exportUri": "https://drive.google.com/file/d/x",
                            "driveId": "drive-1",
                        },
                    }],
                    "nextPageToken": "next",
                }),
            ),
            (
                "google_meet_get_recording",
                json!({"recording": "conferenceRecords/r1/recordings/rec1"}),
                "GET /conferenceRecords/r1/recordings/rec1",
                None,
                json!({
                    "name": "conferenceRecords/r1/recordings/rec1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "driveDestination": {"driveId": "drive-1"},
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/recordings/rec1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "driveDestination": {"driveId": "drive-1"},
                }),
            ),
            (
                "google_meet_list_transcripts",
                json!({
                    "conference_record": "conferenceRecords/r1",
                    "page_size": 100,
                }),
                "GET /conferenceRecords/r1/transcripts?pageSize=100",
                None,
                json!({
                    "transcripts": [{
                        "name": "conferenceRecords/r1/transcripts/t1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "docsDestination": {
                            "documentId": "doc-1",
                            "exportUri": "https://docs.google.com/document/d/doc-1",
                        },
                        "unused": true,
                    }],
                    "nextPageToken": "next-t",
                }),
                json!({
                    "transcripts": [{
                        "name": "conferenceRecords/r1/transcripts/t1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "docsDestination": {
                            "documentId": "doc-1",
                            "exportUri": "https://docs.google.com/document/d/doc-1",
                        },
                    }],
                    "nextPageToken": "next-t",
                }),
            ),
            (
                "google_meet_get_transcript",
                json!({"transcript": "conferenceRecords/r1/transcripts/t1"}),
                "GET /conferenceRecords/r1/transcripts/t1",
                None,
                json!({
                    "name": "conferenceRecords/r1/transcripts/t1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "docsDestination": {"documentId": "doc-1"},
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/transcripts/t1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "docsDestination": {"documentId": "doc-1"},
                }),
            ),
            (
                "google_meet_list_transcript_entries",
                json!({
                    "transcript": "conferenceRecords/r1/transcripts/t1",
                    "page_token": "page.2~a_b-c",
                }),
                "GET /conferenceRecords/r1/transcripts/t1/entries?pageToken=page.2~a_b-c",
                None,
                json!({
                    "entries": [{
                        "name": "conferenceRecords/r1/transcripts/t1/entries/e1",
                        "participant": "conferenceRecords/r1/participants/p1",
                        "text": "Hello team",
                        "languageCode": "en-US",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:00:05Z",
                        "unused": true,
                    }],
                    "nextPageToken": "n3",
                }),
                json!({
                    "entries": [{
                        "name": "conferenceRecords/r1/transcripts/t1/entries/e1",
                        "participant": "conferenceRecords/r1/participants/p1",
                        "text": "Hello team",
                        "languageCode": "en-US",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:00:05Z",
                    }],
                    "nextPageToken": "n3",
                }),
            ),
            (
                "google_meet_get_transcript_entry",
                json!({
                    "transcript_entry":
                        "conferenceRecords/r1/transcripts/t1/entries/e1",
                }),
                "GET /conferenceRecords/r1/transcripts/t1/entries/e1",
                None,
                json!({
                    "name": "conferenceRecords/r1/transcripts/t1/entries/e1",
                    "participant": "conferenceRecords/r1/participants/p1",
                    "text": "Hello team",
                    "languageCode": "en-US",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:00:05Z",
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/transcripts/t1/entries/e1",
                    "participant": "conferenceRecords/r1/participants/p1",
                    "text": "Hello team",
                    "languageCode": "en-US",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:00:05Z",
                }),
            ),
            (
                "google_meet_list_smart_notes",
                json!({
                    "conference_record": "conferenceRecords/r1",
                    "page_size": 1,
                    "page_token": "abc",
                }),
                "GET /conferenceRecords/r1/smartNotes?pageSize=1&pageToken=abc",
                None,
                json!({
                    "smartNotes": [{
                        "name": "conferenceRecords/r1/smartNotes/n1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "docsDestination": {"documentId": "doc-2"},
                        "unused": true,
                    }],
                    "nextPageToken": "next-n",
                }),
                json!({
                    "smartNotes": [{
                        "name": "conferenceRecords/r1/smartNotes/n1",
                        "state": "FILE_GENERATED",
                        "startTime": "2024-01-01T00:00:00Z",
                        "endTime": "2024-01-01T00:30:00Z",
                        "docsDestination": {"documentId": "doc-2"},
                    }],
                    "nextPageToken": "next-n",
                }),
            ),
            (
                "google_meet_get_smart_note",
                json!({"smart_note": "conferenceRecords/r1/smartNotes/n1"}),
                "GET /conferenceRecords/r1/smartNotes/n1",
                None,
                json!({
                    "name": "conferenceRecords/r1/smartNotes/n1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "docsDestination": {"documentId": "doc-2"},
                    "unused": true,
                }),
                json!({
                    "name": "conferenceRecords/r1/smartNotes/n1",
                    "state": "FILE_GENERATED",
                    "startTime": "2024-01-01T00:00:00Z",
                    "endTime": "2024-01-01T00:30:00Z",
                    "docsDestination": {"documentId": "doc-2"},
                }),
            ),
        ];

        for (action, input, line, body, response, expected) in cases {
            let connector = connector_with(vec![(line, 200, response)]);
            let value = connector
                .execute(&context(), action, input)
                .await
                .unwrap_or_else(|error| panic!("`{action}` failed: {error}"));

            assert_eq!(value, expected, "{action}");
            assert_eq!(connector.api.requests(), vec![line.to_string()], "{action}");
            assert_eq!(connector.api.bodies(), vec![body], "{action}");
            assert!(!connector.api.requests()[0].contains(TOKEN), "{action}");
        }
    }

    #[tokio::test]
    async fn create_and_update_build_only_the_provided_config() {
        let create_empty =
            connector_with(vec![("POST /spaces", 200, json!({"name": "spaces/abc"}))]);
        let value = create_empty
            .execute(&context(), "google_meet_create_space", json!({}))
            .await
            .expect("create space");
        assert_eq!(value, json!({"name": "spaces/abc"}));
        assert_eq!(create_empty.api.bodies(), vec![Some(json!({}))]);

        let create_access =
            connector_with(vec![("POST /spaces", 200, json!({"name": "spaces/abc"}))]);
        create_access
            .execute(
                &context(),
                "google_meet_create_space",
                json!({"access_type": "OPEN"}),
            )
            .await
            .expect("create space");
        assert_eq!(
            create_access.api.bodies(),
            vec![Some(json!({"config": {"accessType": "OPEN"}}))]
        );

        let update_access = connector_with(vec![(
            "PATCH /spaces/abc?updateMask=config.accessType",
            200,
            json!({"name": "spaces/abc"}),
        )]);
        update_access
            .execute(
                &context(),
                "google_meet_update_space",
                json!({"space_name": "spaces/abc", "access_type": "OPEN"}),
            )
            .await
            .expect("update space");
        assert_eq!(
            update_access.api.requests(),
            vec!["PATCH /spaces/abc?updateMask=config.accessType".to_string()]
        );
        assert_eq!(
            update_access.api.bodies(),
            vec![Some(json!({"config": {"accessType": "OPEN"}}))]
        );

        let update_entry = connector_with(vec![(
            "PATCH /spaces/abc?updateMask=config.entryPointAccess",
            200,
            json!({"name": "spaces/abc"}),
        )]);
        update_entry
            .execute(
                &context(),
                "google_meet_update_space",
                json!({"space_name": "spaces/abc", "entry_point_access": "ALL"}),
            )
            .await
            .expect("update space");
        assert_eq!(
            update_entry.api.bodies(),
            vec![Some(json!({"config": {"entryPointAccess": "ALL"}}))]
        );
    }

    #[test]
    fn list_queries_are_omitted_when_not_provided() {
        let call = plan("google_meet_list_conference_records", &json!({}))
            .expect("list conference records");
        assert_eq!(call.request_line(), "GET /conferenceRecords");
        assert!(call.query.is_empty());

        let call = plan(
            "google_meet_list_participants",
            &json!({"conference_record": "conferenceRecords/r1"}),
        )
        .expect("list participants");
        assert_eq!(
            call.request_line(),
            "GET /conferenceRecords/r1/participants"
        );
        assert!(call.query.is_empty());

        let call = plan(
            "google_meet_list_transcript_entries",
            &json!({"transcript": "conferenceRecords/r1/transcripts/t1"}),
        )
        .expect("list transcript entries");
        assert_eq!(
            call.request_line(),
            "GET /conferenceRecords/r1/transcripts/t1/entries"
        );
        assert!(call.query.is_empty());
    }

    #[tokio::test]
    async fn resource_names_reject_malformed_values_without_sending() {
        let long_segment = "a".repeat(MAX_SEGMENT_LEN + 1);
        let space_cases: Vec<String> = vec![
            String::new(),
            "spaces".to_string(),
            "spaces/".to_string(),
            "/spaces/abc".to_string(),
            "spaces/abc/extra".to_string(),
            "space/abc".to_string(),
            "spaces/..".to_string(),
            "spaces/.".to_string(),
            "spaces/a.b".to_string(),
            "spaces/abc?x=1".to_string(),
            "spaces/abc#frag".to_string(),
            "spaces/abc%2Fdef".to_string(),
            "spaces/abc def".to_string(),
            "spaces/abc\n".to_string(),
            "spaces/abc\t".to_string(),
            "spaces/é".to_string(),
            " spaces/abc".to_string(),
            "spaces/abc ".to_string(),
            format!("spaces/{long_segment}"),
            "https://meet.googleapis.com/v2/spaces/abc".to_string(),
        ];

        for value in space_cases {
            let connector = connector_with(Vec::new());
            for action in [
                "google_meet_get_space",
                "google_meet_update_space",
                "google_meet_end_active_conference",
            ] {
                let mut input = json!({"space_name": value});
                if action == "google_meet_update_space" {
                    input = json!({"space_name": value, "access_type": "OPEN"});
                }
                match connector.execute(&context(), action, input).await {
                    Err(ConnectorError::InvalidInput(message)) => {
                        assert!(message.contains("`space_name`"), "{action}: {message}")
                    }
                    other => panic!("`{action}` accepted `{value}`: {other:?}"),
                }
            }
            assert!(connector.api.requests().is_empty());
        }

        let other_cases: [(&str, &str, Vec<&str>); 8] = [
            (
                "google_meet_get_conference_record",
                "conference_record",
                vec![
                    "conferenceRecords/r1/extra",
                    "conferenceRecords/",
                    "conferences/r1",
                    "conferenceRecords/r.1",
                    "conferenceRecords/r1:endActiveConference",
                    "conferenceRecords/r1?foo=1",
                    "conferenceRecords/../spaces/abc",
                ],
            ),
            (
                "google_meet_get_participant",
                "participant",
                vec![
                    "conferenceRecords/r1/participant/p1",
                    "conferenceRecords/r1/participants/p1/extra",
                    "conferenceRecords/r1/participants/",
                    "conferenceRecords/r1/participants/p.1",
                    "spaces/abc",
                ],
            ),
            (
                "google_meet_get_participant_session",
                "participant_session",
                vec![
                    "conferenceRecords/r1/participants/p1/participantSessions",
                    "conferenceRecords/r1/participants/p1/participantSessions/s.1",
                    "conferenceRecords/r1/participants/p1/participantSessions/s1/x",
                    "conferenceRecords/r1/participants/p1/participantSessions/s1%2F",
                    "conferenceRecords/r1/participants/p1/sessions/s1",
                ],
            ),
            (
                "google_meet_get_recording",
                "recording",
                vec![
                    "conferenceRecords/r1/recording/rec1",
                    "conferenceRecords/r1/recordings/rec.1",
                    "conferenceRecords/r1/recordings/rec1/extra",
                    "conferenceRecords/r1/recordings/",
                ],
            ),
            (
                "google_meet_get_transcript",
                "transcript",
                vec![
                    "conferenceRecords/r1/transcript/t1",
                    "conferenceRecords/r1/transcripts/t.1",
                    "conferenceRecords/r1/transcripts/t1/extra",
                    "conferenceRecords/r1/transcripts/",
                ],
            ),
            (
                "google_meet_get_transcript_entry",
                "transcript_entry",
                vec![
                    "conferenceRecords/r1/transcripts/t1/entry/e1",
                    "conferenceRecords/r1/transcripts/t1/entries/e.1",
                    "conferenceRecords/r1/transcripts/t1/entries/",
                    "conferenceRecords/r1/transcripts/t1/entries/e1/extra",
                    "conferenceRecords/r1/transcripts/t1/e1",
                ],
            ),
            (
                "google_meet_get_smart_note",
                "smart_note",
                vec![
                    "conferenceRecords/r1/smartnotes/n1",
                    "conferenceRecords/r1/smartNotes/n.1",
                    "conferenceRecords/r1/smartNotes/n1/extra",
                    "conferenceRecords/r1/smartNotes/",
                    "conferenceRecords/r1/smart_note/n1",
                ],
            ),
            (
                "google_meet_list_participants",
                "conference_record",
                vec![
                    "conferenceRecords/r.1",
                    "conferenceRecords/r1/participants",
                    "spaces/abc",
                ],
            ),
        ];

        for (action, field, values) in other_cases {
            for value in values {
                let connector = connector_with(Vec::new());
                let input = json!({ field: value });
                match connector.execute(&context(), action, input).await {
                    Err(ConnectorError::InvalidInput(message)) => {
                        assert!(
                            message.contains(&format!("`{field}`")),
                            "{action}: {message}"
                        )
                    }
                    other => panic!("`{action}` accepted `{value}`: {other:?}"),
                }
                assert!(connector.api.requests().is_empty(), "{action}");
            }
        }
    }

    #[test]
    fn valid_resource_name_boundaries_are_accepted() {
        let longest = format!("spaces/{}", "a".repeat(MAX_SEGMENT_LEN));
        assert!(plan("google_meet_get_space", &json!({"space_name": longest})).is_ok());

        let mixed = "spaces/A_b-09";
        assert!(plan("google_meet_get_space", &json!({"space_name": mixed})).is_ok());

        let longest_token = "a".repeat(MAX_PAGE_TOKEN_LEN);
        let call = plan(
            "google_meet_list_participants",
            &json!({
                "conference_record": "conferenceRecords/r1",
                "page_token": longest_token,
            }),
        )
        .expect("page token boundary");
        assert_eq!(call.query[0].1.len(), MAX_PAGE_TOKEN_LEN);

        for size in [1, 100] {
            let call = plan(
                "google_meet_list_recordings",
                &json!({
                    "conference_record": "conferenceRecords/r1",
                    "page_size": size,
                }),
            )
            .expect("page size boundary");
            assert_eq!(call.query[0], ("pageSize".to_string(), size.to_string()));
        }
    }

    #[tokio::test]
    async fn invalid_inputs_name_the_field_and_send_nothing() {
        let cases: Vec<(&str, Value, &str)> = vec![
            (
                "google_meet_get_space",
                json!("spaces/abc"),
                "input must be a JSON object",
            ),
            (
                "google_meet_get_space",
                json!([]),
                "input must be a JSON object",
            ),
            ("google_meet_get_space", json!({}), "`space_name`"),
            (
                "google_meet_get_space",
                json!({"space_name": 42}),
                "`space_name`",
            ),
            (
                "google_meet_get_conference_record",
                json!({}),
                "`conference_record`",
            ),
            (
                "google_meet_get_participant",
                json!({"participant": true}),
                "`participant`",
            ),
            ("google_meet_get_recording", json!({}), "`recording`"),
            (
                "google_meet_get_transcript",
                json!({"transcript": 1}),
                "`transcript`",
            ),
            (
                "google_meet_get_transcript_entry",
                json!({}),
                "`transcript_entry`",
            ),
            (
                "google_meet_get_smart_note",
                json!({"smart_note": []}),
                "`smart_note`",
            ),
            (
                "google_meet_create_space",
                json!({"access_type": "PUBLIC"}),
                "`access_type`",
            ),
            (
                "google_meet_create_space",
                json!({"access_type": "open"}),
                "`access_type`",
            ),
            (
                "google_meet_create_space",
                json!({"access_type": 1}),
                "`access_type`",
            ),
            (
                "google_meet_create_space",
                json!({"access_type": ""}),
                "`access_type`",
            ),
            (
                "google_meet_create_space",
                json!({"entry_point_access": "creator_app_only"}),
                "`entry_point_access`",
            ),
            (
                "google_meet_create_space",
                json!({"entry_point_access": "ALL "}),
                "`entry_point_access`",
            ),
            (
                "google_meet_create_space",
                json!({"entry_point_access": []}),
                "`entry_point_access`",
            ),
            (
                "google_meet_update_space",
                json!({"space_name": "spaces/abc"}),
                "`access_type`",
            ),
            (
                "google_meet_update_space",
                json!({"space_name": "spaces/abc", "access_type": "TRUSTED", "entry_point_access": ""}),
                "`entry_point_access`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_size": 0}),
                "`page_size`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_size": 101}),
                "`page_size`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_size": -1}),
                "`page_size`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_size": 1.5}),
                "`page_size`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_size": "25"}),
                "`page_size`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": ""}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": 5}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": "bad token"}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": "bad/token"}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": "bad+token"}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": "bad%20"}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"page_token": "a".repeat(MAX_PAGE_TOKEN_LEN + 1)}),
                "`page_token`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"filter": 7}),
                "`filter`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"filter": ""}),
                "`filter`",
            ),
            (
                "google_meet_list_conference_records",
                json!({"filter": "a".repeat(MAX_FILTER_LEN + 1)}),
                "`filter`",
            ),
            (
                "google_meet_list_participants",
                json!({"conference_record": "conferenceRecords/r1", "page_size": 0}),
                "`page_size`",
            ),
            (
                "google_meet_list_participant_sessions",
                json!({"participant": "conferenceRecords/r1/participants/p1", "page_token": "bad token"}),
                "`page_token`",
            ),
            (
                "google_meet_list_recordings",
                json!({"conference_record": "conferenceRecords/r1", "page_size": 101}),
                "`page_size`",
            ),
            (
                "google_meet_list_transcripts",
                json!({"conference_record": "conferenceRecords/r1", "page_token": "bad/token"}),
                "`page_token`",
            ),
            (
                "google_meet_list_transcript_entries",
                json!({"transcript": "conferenceRecords/r1/transcripts/t1", "page_size": 0}),
                "`page_size`",
            ),
            (
                "google_meet_list_smart_notes",
                json!({"conference_record": "conferenceRecords/r1", "page_token": 9}),
                "`page_token`",
            ),
            (
                "google_meet_list_smart_notes",
                json!({"conference_record": "conferenceRecords/r1", "unexpected": 1}),
                "`unexpected`",
            ),
        ];

        for (action, input, field) in cases {
            let connector = connector_with(Vec::new());
            match connector.execute(&context(), action, input).await {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(message.contains(field), "{action}: {message}")
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(connector.api.requests().is_empty(), "{action}");
        }
    }

    #[tokio::test]
    async fn every_action_rejects_unknown_keys() {
        let actions = [
            "google_meet_create_space",
            "google_meet_get_space",
            "google_meet_update_space",
            "google_meet_end_active_conference",
            "google_meet_list_conference_records",
            "google_meet_get_conference_record",
            "google_meet_list_participants",
            "google_meet_get_participant",
            "google_meet_list_participant_sessions",
            "google_meet_get_participant_session",
            "google_meet_list_recordings",
            "google_meet_get_recording",
            "google_meet_list_transcripts",
            "google_meet_get_transcript",
            "google_meet_list_transcript_entries",
            "google_meet_get_transcript_entry",
            "google_meet_list_smart_notes",
            "google_meet_get_smart_note",
        ];

        for action in actions {
            let connector = connector_with(Vec::new());
            match connector
                .execute(
                    &context(),
                    action,
                    json!({"unexpected": 1, "url": "https://example.invalid"}),
                )
                .await
            {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(
                        message.contains("`unexpected`") || message.contains("`url`"),
                        "{action}: {message}"
                    )
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(connector.api.requests().is_empty(), "{action}");
        }
    }

    #[test]
    fn supported_filters_are_accepted_and_unsupported_filters_rejected() {
        let supported = [
            "space.name = \"spaces/abc\"",
            "space.name=\"spaces/abc\"",
            "space.meeting_code = \"abc-mnop-xyz\"",
            "start_time>=\"2024-01-01T00:00:00.000Z\" AND start_time<=\"2024-01-02T00:00:00.000Z\"",
            "end_time IS NULL",
            "start_time IS NOT NULL",
            "space.name = \"spaces/abc\" AND end_time IS NULL",
            "start_time >= \"2024-01-01T00:00:00+05:30\"",
            "start_time >= \"2024-01-01T00:00:00.5+05:30\"",
            "end_time <= \"2024-01-01T00:00:00.123-08:00\"",
            "start_time = \"2024-01-01T00:00:00+23:59\"",
        ];
        for filter in supported {
            let call = plan(
                "google_meet_list_conference_records",
                &json!({"filter": filter}),
            )
            .unwrap_or_else(|error| panic!("`{filter}` rejected: {error}"));
            assert_eq!(
                call.query,
                vec![("filter".to_string(), filter.to_string())],
                "{filter}"
            );
        }

        let rejected = [
            "   ",
            "participant.name = \"participants/p1\"",
            "space.name = \"abc\"",
            "space.name = \"spaces/a.b\"",
            "space.name = \"spaces/abc\" OR space.name = \"spaces/def\"",
            "space.name = \"spaces/abc\"; DROP TABLE x",
            "space.name = \"spaces/abc",
            "space.meeting_code = \"bad code\"",
            "space.meeting_code = \"abc/def\"",
            "start_time = \"yesterday\"",
            "start_time >= \"2024-13-01T00:00:00Z\"",
            "start_time >= \"2024-01-01T25:00:00Z\"",
            "start_time >= \"2024-01-01T00:00:00.00+05:99\"",
            "start_time >= \"2024-01-01T00:00:00+24:00\"",
            "end_time BETWEEN \"a\" AND \"b\"",
            "end_time ISNULL",
            "start_time>= \"2024-01-01T00:00:00Z\" AND",
            "space.name = \"spaces/abc\" ANDspace.name = \"spaces/abc\"",
            "start_time >= \"2024-01-01T00:00:00Z\" and end_time IS NULL",
        ];
        for filter in rejected {
            match plan(
                "google_meet_list_conference_records",
                &json!({"filter": filter}),
            ) {
                Err(ConnectorError::InvalidInput(message)) => {
                    assert!(message.contains("`filter`"), "{filter}: {message}")
                }
                Ok(call) => panic!("`{filter}` accepted as {}", call.request_line()),
                Err(other) => panic!("`{filter}` failed with unexpected error: {other}"),
            }
        }
    }

    #[tokio::test]
    async fn a_revoked_token_is_reported_as_expired() {
        let connector = connector_with(vec![(
            "GET /spaces/abc",
            401,
            json!({"error": {"code": 401, "message": "Invalid Credentials"}}),
        )]);
        let result = connector
            .execute(
                &context(),
                "google_meet_get_space",
                json!({"space_name": "spaces/abc"}),
            )
            .await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
        let error = result.expect_err("expired");
        assert!(!error.to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn forbidden_missing_and_failed_requests_are_provider_errors() {
        let cases: [(&str, Value, &str, u16, Value); 4] = [
            (
                "google_meet_list_conference_records",
                json!({}),
                "GET /conferenceRecords",
                403,
                json!({"error": {"code": 403, "message": "The caller does not have permission"}}),
            ),
            (
                "google_meet_get_participant",
                json!({"participant": "conferenceRecords/r1/participants/missing"}),
                "GET /conferenceRecords/r1/participants/missing",
                404,
                json!({"error": {"message": "Participant not found"}}),
            ),
            (
                "google_meet_create_space",
                json!({}),
                "POST /spaces",
                500,
                json!({"error": {"message": "Internal error"}}),
            ),
            (
                "google_meet_get_space",
                json!({"space_name": "spaces/abc"}),
                "GET /spaces/abc",
                503,
                json!("not an object"),
            ),
        ];

        for (action, input, line, status, body) in cases {
            let connector = connector_with(vec![(line, status, body)]);
            let error = connector
                .execute(&context(), action, input)
                .await
                .expect_err("status accepted");

            match &error {
                ConnectorError::Provider {
                    status: actual,
                    message,
                } => {
                    assert_eq!(*actual, status);
                    assert!(!message.is_empty());
                    assert!(!message.contains(TOKEN));
                }
                other => panic!("`{action}` returned {other:?}"),
            }
            assert!(!error.to_string().contains(TOKEN));
        }

        let long = "x".repeat(MAX_ERROR_MESSAGE + 100);
        match provider_error(500, &json!({"error": {"message": long}}).to_string()) {
            ConnectorError::Provider { status, message } => {
                assert_eq!(status, 500);
                assert_eq!(message.len(), MAX_ERROR_MESSAGE);
            }
            other => panic!("returned {other:?}"),
        }
        match provider_error(502, "not json") {
            ConnectorError::Provider { status, message } => {
                assert_eq!(status, 502);
                assert_eq!(message, "request failed");
            }
            other => panic!("returned {other:?}"),
        }
    }

    #[tokio::test]
    async fn transport_and_malformed_responses_are_mapped_safely() {
        let connector = MeetConnector::with_api(TOKEN.to_string(), MeetApi::Live(None));
        let error = connector
            .execute(
                &context(),
                "google_meet_get_space",
                json!({"space_name": "spaces/abc"}),
            )
            .await
            .expect_err("transport error");
        assert_eq!(error, ConnectorError::Transport("network".to_string()));
        assert!(!error.to_string().contains(TOKEN));

        assert_eq!(interpret(204, ""), Ok(json!({})));
        assert_eq!(interpret(200, "   "), Ok(json!({})));
        match interpret(200, "{not json") {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, MALFORMED_RESPONSE);
            }
            other => panic!("returned {other:?}"),
        }

        let wrong_shape = connector_with(vec![(
            "GET /spaces/abc",
            200,
            json!(["not", "an", "object"]),
        )]);
        match wrong_shape
            .execute(
                &context(),
                "google_meet_get_space",
                json!({"space_name": "spaces/abc"}),
            )
            .await
        {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, MALFORMED_RESPONSE);
            }
            other => panic!("returned {other:?}"),
        }

        let wrong_list = connector_with(vec![(
            "GET /conferenceRecords",
            200,
            json!({"conferenceRecords": "not a list"}),
        )]);
        match wrong_list
            .execute(&context(), "google_meet_list_conference_records", json!({}))
            .await
        {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, MALFORMED_RESPONSE);
            }
            other => panic!("returned {other:?}"),
        }
    }

    #[tokio::test]
    async fn verify_parses_the_account_label_and_maps_errors() {
        assert_eq!(
            parse_userinfo(
                200,
                r#"{"sub":"123","name":"Ada Lovelace","email":"ada@example.test"}"#,
            ),
            Ok("ada@example.test".to_string())
        );
        assert_eq!(
            parse_userinfo(200, r#"{"sub":"123","name":"  Ada Lovelace  "}"#),
            Ok("Ada Lovelace".to_string())
        );
        assert_eq!(
            parse_userinfo(200, r#"{"sub":"123","name":"","email":"   "}"#,),
            Ok("123".to_string())
        );
        assert_eq!(
            parse_userinfo(200, r#"{"sub":"  sub-1  "}"#),
            Ok("sub-1".to_string())
        );

        match parse_userinfo(200, r#"{"sub":""}"#) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, "provider response has no account label");
            }
            other => panic!("returned {other:?}"),
        }
        match parse_userinfo(200, r#"[1,2,3]"#) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, "provider response has no account label");
            }
            other => panic!("returned {other:?}"),
        }
        match parse_userinfo(200, "not json") {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, MALFORMED_RESPONSE);
            }
            other => panic!("returned {other:?}"),
        }
        assert_eq!(parse_userinfo(401, "{}"), Err(ConnectorError::AuthExpired));
        match parse_userinfo(403, r#"{"error":{"message":"Insufficient Permission"}}"#) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 403);
                assert_eq!(message, "Insufficient Permission");
            }
            other => panic!("returned {other:?}"),
        }
        match parse_userinfo(500, r#"{"error":{"message":"Backend Error"}}"#) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 500);
                assert_eq!(message, "Backend Error");
            }
            other => panic!("returned {other:?}"),
        }

        let error = verify_with(None, TOKEN).await.expect_err("no client");
        assert_eq!(error, ConnectorError::Transport("network".to_string()));
        assert!(!error.to_string().contains(TOKEN));
    }

    #[tokio::test]
    async fn unknown_actions_are_not_allowed_and_revoke_succeeds() {
        let connector = connector_with(Vec::new());
        let result = connector
            .execute(&context(), "google_meet_delete_space", json!({}))
            .await;
        assert_eq!(
            result,
            Err(ConnectorError::NotAllowed(
                "google_meet_delete_space".to_string()
            ))
        );
        assert_eq!(connector.revoke(&context()).await, Ok(()));
        assert!(connector.api.requests().is_empty());
    }
}
