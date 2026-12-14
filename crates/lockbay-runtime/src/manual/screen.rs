// Follow child-owned screen changes across PTY read boundaries. Never inject
// display bytes in the middle of a control sequence or into a child alt buffer.
#[derive(Default)]
pub(super) struct Screen {
    alt: bool,
    no_wrap: bool,
    state: Parse,
}
#[derive(Default)]
enum Parse {
    #[default]
    Text,
    Esc,
    Csi(String),
    String,
}
impl Screen {
    pub(super) fn available(&self) -> bool {
        !self.alt && matches!(self.state, Parse::Text)
    }
    pub(super) fn wrap(&self) -> bool {
        !self.no_wrap
    }
    pub(super) fn observe(&mut self, data: &str) {
        use Parse::*;
        for ch in data.chars() {
            match (&mut self.state, ch) {
                (_, '\x1b') => self.state = Esc,
                (_, '\x18' | '\x1a' | '\u{9c}') | (String, '\x07') => self.state = Text,
                (Esc, '[') | (_, '\u{9b}') => self.state = Csi(Default::default()),
                (Esc, ']' | 'P' | '^' | '_') | (_, '\u{9d}' | '\u{90}' | '\u{9e}' | '\u{9f}') => {
                    self.state = String
                }
                (Esc, 'c') => *self = Self::default(),
                (Esc, '0'..='~') => self.state = Text,
                (Csi(args), '@'..='~') => {
                    if matches!(ch, 'h' | 'l')
                        && let Some(modes) = args.strip_prefix('?')
                    {
                        for mode in modes.split(';') {
                            match mode.split(':').next().and_then(|n| n.parse::<u16>().ok()) {
                                Some(47 | 1047 | 1049) => self.alt = ch == 'h',
                                Some(7) => self.no_wrap = ch == 'l',
                                _ => (),
                            }
                        }
                    }
                    self.state = Text;
                }
                (Csi(args), ' '..='?') if args.len() < 4096 => args.push(ch),
                _ => (),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_and_combined_child_modes() {
        let mut screen = Screen::default();
        for n in [47, 1047, 1049] {
            for part in ["\x1b", "[?25;0", &format!("{n};7h")] {
                screen.observe(part);
                assert!(!screen.available());
            }
            screen.observe("\x1b[?7l\x1b[Hchild");
            assert!(!screen.available() && !screen.wrap());
            screen.observe(&format!("\u{9b}?{n}l"));
            assert!(screen.available());
            screen.observe("\x1b]title");
            assert!(!screen.available());
            screen.observe("\x07\x1bc");
            assert!(screen.available() && screen.wrap());
        }
    }
}
