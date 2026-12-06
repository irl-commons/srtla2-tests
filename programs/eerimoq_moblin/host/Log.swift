import Foundation

// The app shows its log in a view. Here it goes to standard error, debug lines included.
func logToStandardError() {
    logger.debugEnabled = true
    logger.handler = { message in
        FileHandle.standardError.write(Data((message + "\n").utf8))
    }
}

func exitWith(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}
