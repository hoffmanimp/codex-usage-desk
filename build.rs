fn main() {
    #[cfg(windows)]
    {
        println!("cargo:rerun-if-changed=public/logo.ico");
        winresource::WindowsResource::new()
            .set_icon("public/logo.ico")
            .set("FileDescription", "Codex Usage Desk")
            .set("ProductName", "Codex Usage Desk")
            .set("OriginalFilename", "codex-usage-desk.exe")
            .compile()
            .expect("could not compile Windows resources");
    }
}
