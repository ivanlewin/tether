// Tether.app's executable. launchd runs this signed bundle so macOS shows "Tether", not the
// Node binary's signer, in Login Items; it then replaces itself with the real command.
import Foundation

let args = CommandLine.arguments
guard args.count > 1 else {
  fputs("usage: Tether <program> [args…]\n", stderr)
  exit(64)
}
var cargs = args.dropFirst().map { strdup($0) } + [nil]
execv(args[1], &cargs)
perror("execv \(args[1])")
exit(1)
