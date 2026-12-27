//! Components: `gpui-base` gives behaviour, focus and keyboard use; these give
//! the look.

mod button;
mod code;
mod data;
mod feedback;
mod field;
mod layout;

pub use button::{Button, ButtonKind, ControlSize};
pub use code::{CodeBlock, DiffView};
pub use data::{
    Block, Chip, GroupHeading, KeyValue, ListRow, RightToLeftTag, RunRow, StageTrack, StatePill,
    Status, TimelineLine,
};
/// The names the screens of the old look use, until they are rebuilt.
pub use data::{Block as Card, Chip as Badge, StatePill as StatusBadge};
pub(crate) use feedback::DIALOG;
pub use feedback::{DecisionBar, Dialog, EmptyState, ErrorNote, Spinner};
pub use field::{Switch, Tabs, TextArea, TextInput};
pub use layout::{Icon, Logo, PageHeader, Panel, ScrollArea, Shell, Sidebar};
