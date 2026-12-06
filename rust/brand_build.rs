// WebService与独立原生引擎共享品牌构建输入；修改显示名不改变稳定产品身份。
pub fn configure(root: &std::path::Path) -> std::path::PathBuf {
    use std::{env, fs, path::PathBuf};
    println!("cargo:rerun-if-env-changed=PRODUCT_BRAND_FILE");
    println!(
        "cargo:rerun-if-changed={}",
        root.join("frontend/rust/brand_build.rs").display()
    );
    let file = env::var_os("PRODUCT_BRAND_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("frontend/product.json"));
    assert!(file.is_absolute(), "PRODUCT_BRAND_FILE必须为绝对路径");
    println!("cargo:rerun-if-changed={}", file.display());
    let brand: serde_json::Value = serde_json::from_slice(
        &read_input(std::fs::File::open(&file).expect("读取外部品牌文件"), 65536)
            .expect("品牌JSON不能超过64KiB"),
    )
    .expect("解析品牌JSON");
    let object = brand.as_object().expect("品牌必须为对象");
    assert!(
        object.keys().all(|k| [
            "schema_version",
            "product_id",
            "display_name",
            "publisher",
            "version",
            "logo",
            "host_ports"
        ]
        .contains(&k.as_str())),
        "未知品牌字段"
    );
    assert_eq!(brand["schema_version"], 1, "品牌schema_version必须为1");
    let field = |key: &str| {
        let value = brand[key].as_str().expect("品牌字段必须为字符串");
        assert!(
            !value.trim().is_empty() && !value.chars().any(char::is_control),
            "品牌字段不能为空或包含控制字符"
        );
        value
    };
    let id = field("product_id");
    assert!(
        id.len() <= 32
            && id.as_bytes()[0].is_ascii_lowercase()
            && id
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'),
        "无效product_id"
    );
    let name = field("display_name");
    assert!(name.chars().count() <= 80, "display_name过长");
    let publisher = field("publisher");
    let version = field("version");
    let ports = brand["host_ports"]
        .as_object()
        .expect("Missing product host_ports");
    assert_eq!(ports.len(), 3, "Expected exactly three product host ports");
    let port = |name: &str| {
        ports
            .get(name)
            .and_then(serde_json::Value::as_u64)
            .filter(|value| (1024..=65535).contains(value))
            .unwrap_or_else(|| panic!("Invalid product host port: {name}"))
    };
    let [https, loopback, connector] = [port("https"), port("loopback"), port("connector")];
    assert!(
        https != loopback && https != connector && loopback != connector,
        "Product host ports must be distinct"
    );
    let directory = file
        .parent()
        .expect("品牌目录")
        .canonicalize()
        .expect("品牌目录");
    let relative = std::path::Path::new(field("logo"));
    assert!(
        !relative.is_absolute()
            && relative
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
        "logo必须是品牌目录内的相对路径"
    );
    let icon = directory
        .join(relative)
        .canonicalize()
        .expect("读取品牌图标");
    assert!(icon.starts_with(&directory), "品牌图标不能越出品牌目录");
    let mime = match icon.extension().and_then(|e| e.to_str()) {
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        _ => panic!("品牌图标仅支持svg/png/ico"),
    };
    let bytes = read_input(std::fs::File::open(&icon).expect("读取图标"), 1024 * 1024)
        .expect("图标不能超过1MiB");
    assert!(
        !bytes.is_empty() && bytes.len() <= 1024 * 1024,
        "图标必须介于1字节和1MiB"
    );
    println!("cargo:rerun-if-changed={}", icon.display());
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    fs::write(out.join("product-id"), id).expect("Write compiled product ID");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        fs::write(
            out.join("product.rc"),
            windows_resources(id, name, publisher, version, 1),
        )
        .expect("Write Windows product resources");
        fs::write(
            out.join("product-library.rc"),
            windows_resources(id, name, publisher, version, 2),
        )
        .expect("Write Windows library resources");
    }
    let output = out.join("product-icon");
    fs::write(&output, bytes).expect("写入品牌图标");
    println!("cargo:rustc-env=PRODUCT_ID={id}");
    println!("cargo:rustc-env=PRODUCT_DISPLAY_NAME={name}");
    println!("cargo:rustc-env=PRODUCT_HTTPS_PORT={https}");
    println!("cargo:rustc-env=PRODUCT_LOOPBACK_PORT={loopback}");
    println!("cargo:rustc-env=PRODUCT_CONNECTOR_PORT={connector}");
    println!("cargo:rustc-env=PRODUCT_ICON_PATH={}", output.display());
    println!("cargo:rustc-env=PRODUCT_ICON_MIME={mime}");
    icon
}

fn windows_resources(
    id: &str,
    name: &str,
    publisher: &str,
    version: &str,
    file_type: u8,
) -> Vec<u8> {
    let quote = |value: &str| value.replace('\\', "\\\\").replace('"', "\"\"");
    let name = quote(name);
    let publisher = quote(publisher);
    let version = quote(version);
    let script = format!(
        r#"LANGUAGE 9, 1
1 ICON "product.ico"
1 VERSIONINFO
FILEOS 0x40004
FILETYPE {file_type}
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "ProductName", "{name}\0"
      VALUE "CompanyName", "{publisher}\0"
      VALUE "InternalName", "{id}\0"
      VALUE "FileVersion", "{version}\0"
      VALUE "ProductVersion", "{version}\0"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1200
  END
END
"#
    );
    std::iter::once(0xfeffu16)
        .chain(script.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn read_input(reader: impl std::io::Read, limit: usize) -> std::io::Result<Vec<u8>> {
    use std::io::{self, Read};
    let allowance = u64::try_from(limit)
        .ok()
        .and_then(|n| n.checked_add(1))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "brand limit overflow"))?;
    let mut bytes = Vec::new();
    reader.take(allowance).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "brand input size limit",
        ));
    }
    Ok(bytes)
}

/// Link the shared product icon and identity into the installed Windows executables.
#[allow(dead_code)]
pub fn configure_executable_icon(root: &std::path::Path, logo: &std::path::Path) {
    link_windows_resources(root, logo, "product", "rustc-link-arg-bins");
}

#[allow(dead_code)]
pub fn configure_library_resources(root: &std::path::Path, logo: &std::path::Path) {
    link_windows_resources(root, logo, "product-library", "rustc-cdylib-link-arg");
}

fn link_windows_resources(
    root: &std::path::Path,
    logo: &std::path::Path,
    stem: &str,
    directive: &str,
) {
    use std::{env, fs, path::PathBuf, process::Command};
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let script = root.join("frontend/build-native-icon.mjs");
    println!("cargo:rerun-if-changed={}", script.display());
    println!(
        "cargo:rerun-if-changed={}",
        root.join("frontend/package-lock.json").display()
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    assert!(
        Command::new("node")
            .arg(script)
            .arg(logo)
            .arg(out.join("product.ico"))
            .status()
            .expect("启动 Node 生成产品图标")
            .success(),
        "生成 Windows 产品图标失败；请先在 frontend 执行 npm ci"
    );
    let compile = |compiler: &std::path::Path| {
        Command::new(compiler)
            .current_dir(&out)
            .args(["/nologo", "/fo"])
            .arg(format!("{stem}.res"))
            .arg(format!("{stem}.rc"))
            .status()
    };
    let status = compile(std::path::Path::new("rc.exe"))
        .or_else(|error| {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error);
            }
            let kits = env::var_os("ProgramFiles(x86)")
                .map(PathBuf::from)
                .ok_or(error)?
                .join("Windows Kits/10/bin");
            let arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else if cfg!(target_arch = "x86") {
                "x86"
            } else {
                "x64"
            };
            let compiler = fs::read_dir(kits)?
                .filter_map(Result::ok)
                .map(|entry| entry.path().join(arch).join("rc.exe"))
                .filter(|path| path.is_file())
                .max()
                .ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "Windows SDK rc.exe")
                })?;
            compile(&compiler)
        })
        .expect("编译 Windows 图标资源需要 Windows SDK");
    assert!(status.success(), "Windows 图标资源编译失败");
    println!(
        "cargo:{directive}={}",
        out.join(format!("{stem}.res")).display()
    );
}

#[cfg(test)]
mod tests {
    use super::read_input;
    use std::io::{self, Read};

    #[test]
    fn brand_json_and_logo_bounds_stop_actual_reads() {
        for limit in [65536, 1024 * 1024] {
            let mut bytes = vec![b' '; limit + 100];
            bytes[..2].copy_from_slice(b"{}");
            assert_eq!(read_input(&bytes[..limit], limit).unwrap().len(), limit);
            let mut reader = io::Cursor::new(bytes);
            assert_eq!(
                read_input(&mut reader, limit).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
            assert_eq!(reader.position(), (limit + 1) as u64);
        }
    }

    #[test]
    fn input_read_errors_are_not_silently_truncated() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "fixture"))
            }
        }
        assert_eq!(
            read_input(Broken, 65536).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
    }
}
