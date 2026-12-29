mod inputs;
mod reply;
#[cfg(test)]
mod tests;

use inputs::*;

use std::future::Future;

use rmcp::{
    handler::server::common::reject_cursor,
    model::{
        CallToolRequestParams, CallToolResponse, Implementation, JsonObject, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
    },
    service::RequestContext,
    ErrorData, RoleServer, ServerHandler,
};
use serde_json::Value;

#[derive(Clone)]
pub(super) struct Editor<D>(pub(super) D);

struct Command {
    name: &'static str,
    description: &'static str,
    read_only: bool,
    fields: &'static [Field],
}

const COMMANDS: &[Command] = &[
    Command {
        name: "hop_list_windows",
        description: "List HOP editor windows and their windowLabel values.",
        read_only: true,
        fields: &[],
    },
    Command {
        name: "hop_new_document",
        description: "Create a blank document only on an empty home screen and return the same metadata as hop_get_document. Never replaces an open document or unsaved edits.",
        read_only: false,
        fields: &[WINDOW],
    },
    Command {
        name: "hop_import_document",
        description: "Import HWP or HWPX bytes as a new unsaved document only on an empty home screen. No password prompts or file access. Returns document metadata including documentId.",
        read_only: false,
        fields: &[WINDOW, Field("format", Input::Format), Field("data", Input::Data)],
    },
    Command {
        name: "hop_list_operations",
        description: "Discover live editor operations, even on Home. Returns total, nextOffset (null at the end), and operations with name, mode (query or edit), parameters [{name,type}], returns and description.",
        read_only: true,
        fields: &[
            WINDOW, Field("filter", Input::Filter), Field("offset", INDEX),
            Field("limit", Input::Integer { min: 1, max: 100, default: 40 }),
        ],
    },
    Command {
        name: "hop_query",
        description: "Run one query from hop_list_operations on the current unsaved document without editing it. Returns document metadata and result.",
        read_only: true,
        fields: &[WINDOW, DOCUMENT, OPERATION, PARAMS],
    },
    Command {
        name: "hop_edit",
        description: "Run one edit from hop_list_operations on the current document as one undo step. Returns updated document metadata and result. Does not save.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT, OPERATION, PARAMS],
    },
    Command {
        name: "hop_batch",
        description: "Apply 1 to 32 edit operations in order as one undo step. Queries are not allowed. Returns updated document metadata and results in order. Does not save.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT, Field("operations", Input::Batch)],
    },
    Command {
        name: "hop_get_document",
        description: "Get documentId, pageCount, sectionCount, dirty, canUndo and canRedo for the current document. Fails if no document is open.",
        read_only: true,
        fields: &[WINDOW],
    },
    Command {
        name: "hop_save",
        description: "Save live edits to the document's tracked .hwp or .hwpx file without a dialog. Refuses external changes, encrypted documents and known content loss. Use hop_save_as for an untitled document. Returns document metadata and format, not the path.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT],
    },
    Command {
        name: "hop_save_as",
        description: "Save live edits to a new .hwp or .hwpx file without a dialog and bind the same documentId to it for future saves. Never overwrites an existing file. Refuses encrypted documents and known content loss. Returns document metadata and format, not the path.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT, Field("path", Input::SavePath)],
    },
    Command {
        name: "hop_read_text",
        description: "Read body text including unsaved edits by zero-based section and paragraph. \
            Returns documentId, section, totalParagraphs, paragraphs [{index, text}] and nextParagraph. \
            Pass nextParagraph as startParagraph in the same section until null. Each response holds \
            up to 100 whole paragraphs and 65,536 Unicode scalar values. A single oversized paragraph cannot be read.",
        read_only: true,
        fields: &[
            WINDOW, DOCUMENT, Field("section", INDEX), Field("startParagraph", INDEX),
            Field("paragraphCount", Input::Integer { min: 1, max: 100, default: 20 }),
        ],
    },
    Command {
        name: "hop_insert_text",
        description: "Insert nonempty plain text (at most 100 lines and 16,384 UTF-8 bytes) without saving. \
            Requires a single caret with no selection in a plain body paragraph without embedded controls. \
            Each line break creates a paragraph. Returns updated document metadata.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT, Field("text", Input::Text)],
    },
    Command {
        name: "hop_undo",
        description: "Undo one edit in the current document. Requires a single body caret with no selection. Returns updated document metadata.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT],
    },
    Command {
        name: "hop_redo",
        description: "Redo one edit in the current document. Requires a single body caret with no selection. Returns updated document metadata.",
        read_only: false,
        fields: &[WINDOW, DOCUMENT],
    },
];

impl Command {
    fn find(name: &str) -> Option<&'static Self> {
        COMMANDS.iter().find(|command| command.name == name)
    }

    fn tool(&self) -> Tool {
        let annotations = ToolAnnotations::new().read_only(self.read_only);
        let annotations = match self.name {
            "hop_save" => annotations.open_world(true).destructive(true),
            "hop_save_as" => annotations.open_world(true).destructive(false),
            _ => annotations.open_world(false),
        };
        Tool::new(self.name, self.description, schema(self.fields)).with_annotations(annotations)
    }

    fn validate(&self, mut arguments: JsonObject) -> Result<Value, &'static str> {
        validate(self.fields, &mut arguments)?;
        Ok(Value::Object(arguments))
    }
}

impl<D, F> ServerHandler for Editor<D>
where
    D: Fn(&'static str, Value) -> F + Send + Sync + 'static,
    F: Future<Output = Result<Value, String>> + Send + 'static,
{
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("HOP", env!("CARGO_PKG_VERSION")))
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        Command::find(name).map(Command::tool)
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        reject_cursor(request.as_ref())?;
        Ok(ListToolsResult::with_all_items(
            COMMANDS.iter().map(Command::tool).collect(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let command = Command::find(&request.name)
            .ok_or_else(|| ErrorData::invalid_params("Unknown HOP tool", None))?;
        let result = match command.validate(request.arguments.unwrap_or_default()) {
            Ok(args) => (self.0)(command.name, args).await,
            Err(message) => Err(message.into()),
        };
        Ok(reply::tool_result(result).into())
    }
}
