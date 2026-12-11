use serde_json::Value;

pub(super) type Checked<T> = Result<T, String>;

pub(super) fn text(v: &Value, max: usize, nonblank: bool) -> Checked<String> {
    let s = v.as_str().ok_or("Input should be a valid string")?;
    let len = s.chars().count();
    if nonblank && s.trim().is_empty() {
        return Err(if len == 0 {
            "String should have at least 1 character"
        } else {
            "Value error, Value must not be empty or whitespace-only"
        }
        .into());
    }
    if len > max {
        return Err(if nonblank {
            format!("Value should have at most {max} items after validation, not {len}")
        } else {
            format!("String should have at most {max} characters")
        });
    }
    Ok(s.into())
}

pub(super) fn integer(v: &Value) -> Checked<i64> {
    if let Some(n) = v.as_i64() {
        return Ok(n);
    }
    if let Some(b) = v.as_bool() {
        return Ok(i64::from(b));
    }
    if let Some(raw) = v.as_str() {
        let s = raw.trim().replace('_', "");
        let n = s
            .split_once('.')
            .filter(|(_, f)| !f.is_empty() && f.bytes().all(|b| b == b'0'))
            .map_or(s.as_str(), |(n, _)| n);
        return n.parse().map_err(|_| {
            "Input should be a valid integer, unable to parse string as an integer".into()
        });
    }
    let n = v.as_f64().ok_or("Input should be a valid integer")?;
    if n.fract() != 0. {
        return Err("Input should be a valid integer, got a number with a fractional part".into());
    }
    Ok(n as i64)
}

pub(super) fn number(v: &Value) -> Checked<f64> {
    if let Some(b) = v.as_bool() {
        return Ok(f64::from(b));
    }
    let n = if let Some(s) = v.as_str() {
        s.trim()
            .replace('_', "")
            .parse()
            .map_err(|_| "Input should be a valid number, unable to parse string as a number")?
    } else {
        v.as_f64().ok_or("Input should be a valid number")?
    };
    if !n.is_finite() {
        return Err("Input should be a finite number".into());
    }
    Ok(n)
}

pub(super) fn boolean(v: &Value) -> Checked<bool> {
    if let Some(b) = v.as_bool() {
        return Ok(b);
    }
    if let Some(s) = v.as_str() {
        return match s.to_ascii_lowercase().as_str() {
            "true" | "yes" | "on" | "1" | "t" | "y" => Ok(true),
            "false" | "no" | "off" | "0" | "f" | "n" => Ok(false),
            _ => Err("Input should be a valid boolean, unable to interpret input".into()),
        };
    }
    match v.as_f64() {
        Some(0.) => Ok(false),
        Some(1.) => Ok(true),
        Some(n) if n.fract() == 0. => {
            Err("Input should be a valid boolean, unable to interpret input".into())
        }
        _ => Err("Input should be a valid boolean".into()),
    }
}

pub(super) fn bounds<T: PartialOrd + std::fmt::Display>(n: T, min: T, max: T) -> Checked<T> {
    if n < min {
        Err(format!("Input should be greater than or equal to {min}"))
    } else if n > max {
        Err(format!("Input should be less than or equal to {max}"))
    } else {
        Ok(n)
    }
}
