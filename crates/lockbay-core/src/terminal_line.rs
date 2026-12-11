use alloc::{string::String, vec::Vec};

pub enum Line {
    Text(String),
    Cancel,
    Reject,
}

/// Guarded shells receive only reconstructed printable text, never a live editor escape
/// or an unchecked Enter. Unknown editing sequences cannot silently change the command.
#[derive(Default)]
pub struct TerminalLine {
    before: Vec<char>,
    after: Vec<char>,
    escape: String,
    invalid: bool,
    cr: bool,
}
impl TerminalLine {
    pub fn draft(&self) -> (&[char], &[char]) {
        (&self.before, &self.after)
    }
    pub fn feed(&mut self, data: &str) -> Vec<Line> {
        let mut out = Vec::new();
        for c in data.chars() {
            if c == '\n' && self.cr {
                self.cr = false;
                continue;
            }
            self.cr = c == '\r';
            match c {
                '\u{3}' => {
                    *self = Self::default();
                    out.push(Line::Cancel);
                }
                '\r' | '\n' => {
                    let line = if self.invalid || !self.escape.is_empty() {
                        Line::Reject
                    } else {
                        Line::Text(self.before.iter().chain(self.after.iter().rev()).collect())
                    };
                    let cr = self.cr;
                    *self = Self::default();
                    self.cr = cr;
                    out.push(line);
                }
                _ if self.invalid => (),
                _ if !self.escape.is_empty() => self.sequence(c),
                '\u{1b}' => self.escape.push(c),
                '\u{8}' | '\u{7f}' => {
                    self.before.pop();
                }
                '\u{1}' => self.after.extend(self.before.drain(..).rev()),
                '\u{5}' => self.before.extend(self.after.drain(..).rev()),
                '\u{b}' => self.after.clear(),
                '\u{15}' => {
                    self.before.clear();
                    self.after.clear();
                }
                '\u{17}' => {
                    while self.before.last().is_some_and(|c| c.is_whitespace()) {
                        self.before.pop();
                    }
                    while self.before.last().is_some_and(|c| !c.is_whitespace()) {
                        self.before.pop();
                    }
                }
                _ if c.is_control() || self.before.len() + self.after.len() >= 32768 => {
                    self.invalid = true
                }
                _ => self.before.push(c),
            }
        }
        out
    }
    fn sequence(&mut self, c: char) {
        self.escape.push(c);
        let seq = self.escape.as_str();
        match seq {
            "\x1b[D" => self.after.extend(self.before.pop()),
            "\x1b[C" => self.before.extend(self.after.pop()),
            "\x1b[H" | "\x1b[1~" => self.after.extend(self.before.drain(..).rev()),
            "\x1b[F" | "\x1b[4~" => self.before.extend(self.after.drain(..).rev()),
            "\x1b[3~" => {
                self.after.pop();
            }
            "\x1b[200~" | "\x1b[201~" => (),
            _ if [
                "\x1b[D",
                "\x1b[C",
                "\x1b[H",
                "\x1b[F",
                "\x1b[1~",
                "\x1b[4~",
                "\x1b[3~",
                "\x1b[200~",
                "\x1b[201~",
            ]
            .iter()
            .any(|s| s.starts_with(seq)) =>
            {
                return;
            }
            _ => self.invalid = true,
        }
        self.escape.clear();
    }
}
