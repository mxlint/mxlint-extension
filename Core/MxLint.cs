using Mendix.StudioPro.ExtensionsAPI.Model;
using Mendix.StudioPro.ExtensionsAPI.Services;
using System.Diagnostics;
using System.Formats.Tar;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using YamlDotNet.Serialization;
using YamlDotNet.Serialization.NamingConventions;

namespace com.cinaq.MxLintExtension.Core;

public class MxLint
{
    private const string DefaultNoqaReason = "Skipped from MxLint extension";
    internal const string DefaultCliVersion = "v3.19.0";
    internal const string BaselineKeyTrailer = "mxlint-baseline:";
    private const string EmptyLintResultsJson = "{\"testsuites\":[],\"rules\":[]}";
    // Lint runs share modelsource, its git repo and the results file, so they must never overlap.
    private static readonly SemaphoreSlim LintRunLock = new(1, 1);
    private readonly IModel _model;
    private readonly ILogService _logService;
    private string _executablePath;
    private readonly string _lintResultsPath;
    private readonly string _configPath;
    private readonly string _cachePath;
    private readonly string _logFilePath;

    public bool DiffMode { get; set; }

    public MxLint(IModel model, ILogService logService)
    {
        _model = model;
        _logService = logService;

        var currentOsPlatform = GetCurrentOSPlatform();
        _cachePath = Path.Combine(_model.Root.DirectoryPath, ".mendix-cache");
        var defaultCliAssetName = ResolveCliAssetName(DefaultCliVersion, currentOsPlatform, RuntimeInformation.OSArchitecture);
        _executablePath = Path.Combine(_cachePath, ResolveLocalExecutableName(defaultCliAssetName));
        _lintResultsPath = Path.Combine(_cachePath, "lint-results.json");
        _configPath = Path.Combine(_model.Root.DirectoryPath, "mxlint.yaml");
        _logFilePath = Path.Combine(_cachePath, "mxlint.logs");
    }

    /// <summary>
    /// Runs export + lint. Returns false when the workflow fails (CLI crash, export error, etc.).
    /// Non-zero lint exit due to rule findings still counts as success because results were written.
    /// </summary>
    public async Task<bool> Lint()
    {
        if (!IsEnabled())
        {
            _logService.Info("MxLint is not enabled for this project; skipping lint.");
            return true;
        }

        await LintRunLock.WaitAsync();
        try
        {
            return await LintExclusive();
        }
        finally
        {
            LintRunLock.Release();
        }
    }

    private async Task<bool> LintExclusive()
    {
        EnsureCacheDirectory();
        LogInfo("======== Lint run started ========");
        try
        {
            LogDebug($"Cache directory: {_cachePath}");
            LogDebug($"Config path: {_configPath}");
            LogDebug($"Lint results path: {_lintResultsPath}");
            await EnsureConfigFile();
            await EnsureCli();
            // Taken before exporting so model edits made during the run mark these results as outdated.
            var resultsStamp = await ComputeResultsStamp();
            var snapshotExportAsBaseline = DiffMode && await PrepareDiffBaseline();
            await ExportModel();
            if (snapshotExportAsBaseline)
            {
                await CommitModelsource();
            }
            await LintModel();
            await SaveModeResults(resultsStamp);
            LogInfo("======== Lint run finished ========");
            return true;
        }
        catch (Exception ex)
        {
            LogError($"Error during linting process: {ex.Message}", ex);
            LogInfo("======== Lint run failed ========");
            return false;
        }
    }

    public string ReadCliLog(int maxCharacters = 500_000)
    {
        EnsureCacheDirectory();
        if (!File.Exists(_logFilePath))
        {
            return string.Empty;
        }

        try
        {
            var content = File.ReadAllText(_logFilePath);
            if (content.Length <= maxCharacters)
            {
                return content;
            }

            return content[^maxCharacters..];
        }
        catch (Exception ex)
        {
            return $"[ERROR] Failed to read CLI log: {ex.Message}";
        }
    }

    public async Task ExportModel()
    {
        await RunProcess($"--config \"{_configPath}\" export", "Exporting model");
    }

    public async Task InitModelsource()
    {
        await RunProcess($"--config \"{_configPath}\" init", "Initializing modelsource");
    }

    public async Task CommitModelsource()
    {
        await RunProcess($"--config \"{_configPath}\" commit", "Committing modelsource");
    }

    /// <summary>
    /// Shows the last results of the current mode (diff or full) as the active lint results.
    /// Returns true when those results are still current; false when they are missing or outdated
    /// (model saved or project commit changed since), in which case the caller should lint again.
    /// Missing results are replaced by an empty result set so results of the other mode are never shown.
    /// </summary>
    public async Task<bool> ActivateModeResults()
    {
        await LintRunLock.WaitAsync();
        try
        {
            var resultsPath = await ResolveResultsPath();
            if (resultsPath == null)
            {
                return false;
            }

            var modeResultsPath = ModeResultsPath;
            Directory.CreateDirectory(Path.GetDirectoryName(resultsPath)!);
            if (!File.Exists(modeResultsPath))
            {
                await File.WriteAllTextAsync(resultsPath, EmptyLintResultsJson, new UTF8Encoding(false));
                // Marks these placeholder results as never produced by a lint run (the UI hides the run time).
                File.SetLastWriteTimeUtc(resultsPath, DateTime.UnixEpoch);
                LogInfo($"No previous {ModeName} lint results available.");
                return false;
            }

            File.Copy(modeResultsPath, resultsPath, overwrite: true);
            var stampPath = modeResultsPath + ".stamp";
            var savedStamp = File.Exists(stampPath) ? await File.ReadAllTextAsync(stampPath) : null;
            var current = savedStamp == await ComputeResultsStamp();
            LogInfo($"Showing previous {ModeName} lint results ({(current ? "up to date" : "outdated")}).");
            return current;
        }
        catch (Exception ex)
        {
            LogError($"Failed to switch to {ModeName} lint results: {ex.Message}", ex);
            return false;
        }
        finally
        {
            LintRunLock.Release();
        }
    }

    private string ModeName => DiffMode ? "diff" : "full";

    private string ModeResultsPath => Path.Combine(_cachePath, $"lint-results-{ModeName}.json");

    internal async Task SaveModeResults(string resultsStamp)
    {
        var resultsPath = await ResolveResultsPath();
        if (resultsPath == null || !File.Exists(resultsPath))
        {
            return;
        }

        File.Copy(resultsPath, ModeResultsPath, overwrite: true);
        await File.WriteAllTextAsync(ModeResultsPath + ".stamp", resultsStamp, new UTF8Encoding(false));
    }

    /// <summary>
    /// Identifies the model state that lint results belong to: the saved model files, the lint config and,
    /// in diff mode, the project commit used as baseline.
    /// </summary>
    internal async Task<string> ComputeResultsStamp()
    {
        var config = await ReadConfig();
        var projectDirectory = ResolveProjectPath(string.IsNullOrWhiteSpace(config.ProjectDirectory) ? "." : config.ProjectDirectory);
        var modelWriteTicks = 0L;
        if (Directory.Exists(projectDirectory))
        {
            var modelFiles = Directory.EnumerateFiles(projectDirectory, "*.mpr", SearchOption.TopDirectoryOnly);
            var mprContents = Path.Combine(projectDirectory, "mprcontents");
            if (Directory.Exists(mprContents))
            {
                modelFiles = modelFiles.Concat(Directory.EnumerateFiles(mprContents, "*", SearchOption.AllDirectories));
            }

            foreach (var file in modelFiles)
            {
                modelWriteTicks = Math.Max(modelWriteTicks, File.GetLastWriteTimeUtc(file).Ticks);
            }
        }

        // UI settings (diff/auto toggles, bookmarks) and the enabled flag do not affect lint results.
        config.Ui = new MxLintConfigUi();
        config.Enabled = null;
        var configHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(config)))[..16];
        var baseline = DiffMode ? (await ResolveProjectHead(projectDirectory))?.Sha ?? "snapshot" : "-";
        return $"model={modelWriteTicks}|config={configHash}|baseline={baseline}";
    }

    private async Task<string?> ResolveResultsPath()
    {
        var config = await ReadConfig();
        return string.IsNullOrWhiteSpace(config.Lint?.JsonFile) ? null : ResolveProjectPath(config.Lint.JsonFile);
    }

    public async Task LintModel()
    {
        var resultsPath = await ResolveResultsPath();
        var previousWriteTime = resultsPath != null && File.Exists(resultsPath)
            ? File.GetLastWriteTimeUtc(resultsPath)
            : (DateTime?)null;

        var diffArg = DiffMode ? " --diff" : string.Empty;
        // CLI exits non-zero when rules fail; results JSON is still written, so allow non-zero.
        var exitCode = await RunProcessAllowNonZero($"--config \"{_configPath}\" lint{diffArg}", "Linting model");
        if (exitCode != 0)
        {
            LogInfo($"Lint finished with exit code {exitCode} (rule findings are expected to be non-zero).");
        }

        if (resultsPath == null)
        {
            return;
        }

        var resultsWritten = File.Exists(resultsPath)
            && (previousWriteTime == null || File.GetLastWriteTimeUtc(resultsPath) != previousWriteTime);
        if (resultsWritten)
        {
            return;
        }

        if (exitCode != 0)
        {
            throw new InvalidOperationException($"Linting model failed with exit code {exitCode}; no lint results were written.");
        }

        // `lint --diff` returns early without writing results when nothing changed; never show stale results.
        Directory.CreateDirectory(Path.GetDirectoryName(resultsPath)!);
        await File.WriteAllTextAsync(resultsPath, EmptyLintResultsJson, new UTF8Encoding(false));
        LogInfo("No changed model documents to lint.");
    }

    /// <summary>
    /// Prepares the modelsource git repository so that <c>lint --diff</c> reports only the model changes
    /// that are not yet committed in the project's git repository (the baseline is the model at project HEAD).
    /// Returns true when no project git baseline is available and the upcoming export must be committed as
    /// the baseline snapshot (diff mode then shows changes since the first lint run).
    /// </summary>
    internal async Task<bool> PrepareDiffBaseline()
    {
        var config = await ReadConfig();
        var projectDirectory = ResolveProjectPath(string.IsNullOrWhiteSpace(config.ProjectDirectory) ? "." : config.ProjectDirectory);
        var modelsourcePath = ResolveProjectPath(string.IsNullOrWhiteSpace(config.Modelsource) ? "modelsource" : config.Modelsource);

        if (IsSameOrAncestorPath(modelsourcePath, _model.Root.DirectoryPath) || IsSameOrAncestorPath(modelsourcePath, projectDirectory))
        {
            throw new InvalidOperationException(
                $"Diff mode needs a dedicated modelsource folder inside the project, but modelsource is '{modelsourcePath}'.");
        }

        // The CLI cannot always create this folder itself (e.g. inside OneDrive), so create it first.
        Directory.CreateDirectory(modelsourcePath);
        await InitModelsource();
        var modelsourceTopLevel = (await RunGitChecked(modelsourcePath, "rev-parse", "--show-toplevel")).Trim();
        if (!PathsEqual(modelsourceTopLevel, modelsourcePath))
        {
            throw new InvalidOperationException(
                $"Modelsource '{modelsourcePath}' is not its own git repository (git root is '{modelsourceTopLevel}').");
        }

        // Keep file contents byte-identical to the export so unchanged documents never show up as changes.
        await RunGitChecked(modelsourcePath, "config", "core.autocrlf", "false");
        await RunGitChecked(modelsourcePath, "config", "core.longpaths", "true");

        var projectHead = await ResolveProjectHead(projectDirectory);
        if (projectHead == null)
        {
            if (!await GitHasCommits(modelsourcePath))
            {
                LogInfo("Project model is not tracked in git; diff mode will show changes made after this first lint run.");
                return true;
            }

            LogInfo("Project model is not tracked in git; diff mode compares with the snapshot from the first lint run.");
            await ResetModelsourceToBaseline(modelsourcePath);
            return false;
        }

        var baselineKey = BuildBaselineKey(projectHead.Sha, Path.GetFileName(_executablePath), config.Export);
        if (await ReadBaselineKey(modelsourcePath) == baselineKey)
        {
            LogDebug($"Diff baseline is up to date with project commit {projectHead.Sha}.");
        }
        else
        {
            await BuildHeadBaseline(projectDirectory, projectHead, modelsourcePath, baselineKey);
        }

        await ResetModelsourceToBaseline(modelsourcePath);
        return false;
    }

    internal sealed record ProjectGitHead(string Sha, string MprFileName, bool HasMprContents);

    /// <summary>
    /// Returns the project's HEAD commit when the project's .mpr file is tracked there; otherwise null.
    /// </summary>
    internal async Task<ProjectGitHead?> ResolveProjectHead(string projectDirectory)
    {
        var mprFiles = Directory.Exists(projectDirectory)
            ? Directory.GetFiles(projectDirectory, "*.mpr")
            : Array.Empty<string>();
        if (mprFiles.Length != 1)
        {
            LogDebug($"Expected exactly one .mpr file in {projectDirectory}, found {mprFiles.Length}.");
            return null;
        }

        var mprFileName = Path.GetFileName(mprFiles[0]);
        var head = await RunGit(projectDirectory, "rev-parse", "--verify", "--quiet", "HEAD^{commit}");
        if (head.ExitCode != 0)
        {
            LogDebug("Project directory has no git HEAD commit.");
            return null;
        }

        if ((await RunGit(projectDirectory, "cat-file", "-e", $"HEAD:./{mprFileName}")).ExitCode != 0)
        {
            LogDebug($"{mprFileName} is not tracked in the project's git HEAD.");
            return null;
        }

        var hasMprContents = (await RunGit(projectDirectory, "cat-file", "-e", "HEAD:./mprcontents")).ExitCode == 0;
        return new ProjectGitHead(head.StdOut.Trim(), mprFileName, hasMprContents);
    }

    internal static string BuildBaselineKey(string projectHeadSha, string cliAssetName, MxLintConfigExport? export)
    {
        return $"{projectHeadSha}|{cliAssetName}|raw={export?.Raw ?? false}|appstore={export?.Appstore ?? false}|filter={export?.Filter ?? string.Empty}";
    }

    internal static async Task<string?> ReadBaselineKey(string modelsourcePath)
    {
        var log = await RunGit(modelsourcePath, "log", "-1", "--format=%B");
        if (log.ExitCode != 0)
        {
            return null;
        }

        return log.StdOut
            .Split('\n')
            .Select(line => line.Trim())
            .Where(line => line.StartsWith(BaselineKeyTrailer, StringComparison.Ordinal))
            .Select(line => line[BaselineKeyTrailer.Length..].Trim())
            .FirstOrDefault();
    }

    private async Task BuildHeadBaseline(string projectDirectory, ProjectGitHead head, string modelsourcePath, string baselineKey)
    {
        LogInfo($"Building diff baseline from project commit {head.Sha[..Math.Min(head.Sha.Length, 12)]}...");
        var workDirectory = Path.Combine(_cachePath, "mxlint-baseline");
        var projectCopy = Path.Combine(workDirectory, "project");
        DeleteDirectory(workDirectory);
        Directory.CreateDirectory(projectCopy);
        try
        {
            await ExtractHeadModel(projectDirectory, head, projectCopy);

            // Export into the real modelsource folder: the CLI shortens file names based on the absolute
            // output path length, so any other folder could produce different names for the same document.
            ClearModelsourceWorkingTree(modelsourcePath);
            var overlayConfigPath = Path.Combine(workDirectory, "mxlint-baseline.yaml");
            await File.WriteAllTextAsync(overlayConfigPath, BuildBaselineOverlayConfig(projectCopy), new UTF8Encoding(false));
            await RunProcess($"--config \"{overlayConfigPath}\" export", "Exporting diff baseline");

            await CommitBaselineTree(modelsourcePath, head.Sha, baselineKey);
        }
        finally
        {
            try
            {
                DeleteDirectory(workDirectory);
            }
            catch (Exception ex)
            {
                LogDebug($"Could not remove diff baseline work directory: {ex.Message}");
            }
        }
    }

    internal static async Task ExtractHeadModel(string projectDirectory, ProjectGitHead head, string destination)
    {
        var startInfo = CreateGitStartInfo(projectDirectory);
        foreach (var arg in new[] { "archive", "--format=tar", "HEAD", "--", head.MprFileName })
        {
            startInfo.ArgumentList.Add(arg);
        }
        if (head.HasMprContents)
        {
            startInfo.ArgumentList.Add("mprcontents");
        }

        using var process = new Process { StartInfo = startInfo };
        process.Start();
        var stderrTask = process.StandardError.ReadToEndAsync();
        await TarFile.ExtractToDirectoryAsync(process.StandardOutput.BaseStream, destination, overwriteFiles: true);
        // Drain trailing tar padding so git can exit.
        await process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
        await process.WaitForExitAsync();
        var stderr = await stderrTask;
        if (process.ExitCode != 0)
        {
            throw new InvalidOperationException($"git archive of the project HEAD model failed: {stderr.Trim()}");
        }
    }

    internal static string BuildBaselineOverlayConfig(string projectDirectory)
    {
        return $"projectDirectory: {QuoteYaml(projectDirectory)}\n";
    }

    /// <summary>
    /// Removes everything from the modelsource folder except its git metadata.
    /// </summary>
    internal static void ClearModelsourceWorkingTree(string modelsourcePath)
    {
        var entries = Directory.EnumerateFileSystemEntries(modelsourcePath)
            .Where(entry => !string.Equals(Path.GetFileName(entry), ".git", StringComparison.OrdinalIgnoreCase))
            .ToList();

        foreach (var entry in entries)
        {
            var files = Directory.Exists(entry)
                ? Directory.EnumerateFiles(entry, "*", SearchOption.AllDirectories)
                : new[] { entry };
            foreach (var file in files)
            {
                File.SetAttributes(file, FileAttributes.Normal);
                File.Delete(file);
            }
        }

        // Empty folders are harmless for git; sync clients such as OneDrive can briefly lock them.
        foreach (var directory in entries.Where(Directory.Exists))
        {
            try
            {
                Directory.Delete(directory, true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
            }
        }
    }

    /// <summary>
    /// Commits the exported baseline in the modelsource folder, recording the baseline key as a trailer.
    /// </summary>
    internal static async Task CommitBaselineTree(string modelsourcePath, string projectHeadSha, string baselineKey)
    {
        await RunGitChecked(modelsourcePath, "add", "-A", ".");
        await RunGitChecked(modelsourcePath,
            "-c", "user.name=mxlint", "-c", "user.email=mxlint@localhost",
            "commit", "--allow-empty", "--no-verify", "-q",
            "-m", $"mxlint: diff baseline for project commit {projectHeadSha}",
            "-m", $"{BaselineKeyTrailer} {baselineKey}");
    }

    /// <summary>
    /// Restores the modelsource working tree to the baseline so stale files from renamed or deleted
    /// documents disappear before the current model is exported over it.
    /// </summary>
    internal static async Task ResetModelsourceToBaseline(string modelsourcePath)
    {
        await RunGitChecked(modelsourcePath, "reset", "-q", "--hard", "HEAD");
        var clean = await RunGit(modelsourcePath, "clean", "-fdq");
        if (clean.ExitCode == 0)
        {
            return;
        }

        // Failing to remove an emptied folder (e.g. locked by OneDrive) is harmless; leftover files are not.
        var leftovers = (await RunGitChecked(modelsourcePath, "ls-files", "--others", "--exclude-standard")).Trim();
        if (leftovers.Length > 0)
        {
            throw new InvalidOperationException(
                $"Could not remove stale files from modelsource: {clean.StdErr.Trim()}");
        }
    }

    private static async Task<bool> GitHasCommits(string directory)
    {
        return (await RunGit(directory, "rev-parse", "--verify", "--quiet", "HEAD")).ExitCode == 0;
    }

    internal sealed record GitResult(int ExitCode, string StdOut, string StdErr);

    private static ProcessStartInfo CreateGitStartInfo(string workingDirectory)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = "git",
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        startInfo.ArgumentList.Add("-c");
        startInfo.ArgumentList.Add("core.longpaths=true");
        return startInfo;
    }

    internal static async Task<GitResult> RunGit(string workingDirectory, params string[] args)
    {
        var startInfo = CreateGitStartInfo(workingDirectory);
        foreach (var arg in args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        using var process = new Process { StartInfo = startInfo };
        process.Start();
        var stdoutTask = process.StandardOutput.ReadToEndAsync();
        var stderrTask = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        return new GitResult(process.ExitCode, await stdoutTask, await stderrTask);
    }

    private static async Task<string> RunGitChecked(string workingDirectory, params string[] args)
    {
        var result = await RunGit(workingDirectory, args);
        if (result.ExitCode != 0)
        {
            throw new InvalidOperationException(
                $"git {string.Join(' ', args)} failed in {workingDirectory} (exit {result.ExitCode}): {result.StdErr.Trim()}");
        }
        return result.StdOut;
    }

    private string ResolveProjectPath(string path)
    {
        return Path.GetFullPath(Path.IsPathRooted(path) ? path : Path.Combine(_model.Root.DirectoryPath, path));
    }

    internal static bool IsSameOrAncestorPath(string candidate, string path)
    {
        var normalizedCandidate = NormalizeDirectoryPath(candidate);
        var normalizedPath = NormalizeDirectoryPath(path);
        return normalizedPath.StartsWith(normalizedCandidate, PathComparison);
    }

    private static bool PathsEqual(string first, string second)
    {
        return string.Equals(NormalizeDirectoryPath(first), NormalizeDirectoryPath(second), PathComparison);
    }

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    private static string NormalizeDirectoryPath(string path)
    {
        var full = Path.GetFullPath(path.Replace('/', Path.DirectorySeparatorChar));
        return Path.EndsInDirectorySeparator(full) ? full : full + Path.DirectorySeparatorChar;
    }

    private static string QuoteYaml(string value)
    {
        return "'" + value.Replace("'", "''") + "'";
    }

    private static void DeleteDirectory(string path)
    {
        if (!Directory.Exists(path))
        {
            return;
        }

        foreach (var file in Directory.EnumerateFiles(path, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }
        Directory.Delete(path, true);
    }

    public async Task AddNoqaRules(IEnumerable<NoqaDocumentRules> entries)
    {
        EnsureCacheDirectory();
        await EnsureConfigFile();
        var config = await ReadConfig();

        config.Lint ??= new MxLintConfigLint();
        config.Lint.Skip ??= new Dictionary<string, List<MxLintConfigSkipRule>>(StringComparer.OrdinalIgnoreCase);

        foreach (var entry in entries)
        {
            var documentPath = NormalizeDocumentPath(entry.Document);
            if (string.IsNullOrWhiteSpace(documentPath))
            {
                continue;
            }

            if (!config.Lint.Skip.TryGetValue(documentPath, out var skipRules))
            {
                skipRules = new List<MxLintConfigSkipRule>();
                config.Lint.Skip[documentPath] = skipRules;
            }

            var existingRules = skipRules
                .Where(item => !string.IsNullOrWhiteSpace(item.Rule))
                .Select(item => item.Rule)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);

            foreach (var ruleNumber in entry.Rules.Select(NormalizeRuleNumber).Where(rule => !string.IsNullOrWhiteSpace(rule)))
            {
                if (existingRules.Contains(ruleNumber))
                {
                    continue;
                }

                skipRules.Add(new MxLintConfigSkipRule
                {
                    Rule = ruleNumber,
                    Reason = string.IsNullOrWhiteSpace(entry.Reason) ? DefaultNoqaReason : entry.Reason.Trim(),
                    Date = DateTime.UtcNow.ToString("yyyy-MM-dd")
                });

                existingRules.Add(ruleNumber);
            }
        }

        await WriteConfig(config);
    }

    public async Task RemoveNoqaRules(IEnumerable<NoqaDocumentRules> entries)
    {
        EnsureCacheDirectory();
        await EnsureConfigFile();
        var config = await ReadConfig();

        config.Lint ??= new MxLintConfigLint();
        config.Lint.Skip ??= new Dictionary<string, List<MxLintConfigSkipRule>>(StringComparer.OrdinalIgnoreCase);

        foreach (var entry in entries)
        {
            var documentPath = NormalizeDocumentPath(entry.Document);
            if (string.IsNullOrWhiteSpace(documentPath))
            {
                continue;
            }

            if (!config.Lint.Skip.TryGetValue(documentPath, out var skipRules))
            {
                continue;
            }

            var rulesToRemove = entry.Rules
                .Select(NormalizeRuleNumber)
                .Where(rule => !string.IsNullOrWhiteSpace(rule))
                .ToHashSet(StringComparer.OrdinalIgnoreCase);

            if (rulesToRemove.Count == 0)
            {
                continue;
            }

            skipRules.RemoveAll(item => !string.IsNullOrWhiteSpace(item.Rule) && rulesToRemove.Contains(item.Rule));
            if (skipRules.Count == 0)
            {
                config.Lint.Skip.Remove(documentPath);
            }
        }

        await WriteConfig(config);
    }

    public async Task<List<string>> GetBookmarkedIds()
    {
        var config = await ReadConfig();
        config.Ui ??= new MxLintConfigUi();

        return config.Ui.Bookmarks
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(value => value, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public async Task SaveBookmarkedIds(IEnumerable<string> bookmarks)
    {
        if (!IsEnabled())
        {
            LogDebug("MxLint is not enabled for this project; not saving bookmarks.");
            return;
        }

        EnsureCacheDirectory();
        await EnsureConfigFile();
        var config = await ReadConfig();
        config.Ui ??= new MxLintConfigUi();

        config.Ui.Bookmarks = bookmarks
            .Where(value => !string.IsNullOrWhiteSpace(value))
            .Select(value => value.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(value => value, StringComparer.OrdinalIgnoreCase)
            .ToList();

        await WriteConfig(config);
    }

    /// <summary>
    /// MxLint is enabled for a project when mxlint.yaml exists and does not say <c>enabled: false</c>.
    /// Read-only, so it never creates files in projects that do not use MxLint.
    /// </summary>
    public bool IsEnabled()
    {
        if (!File.Exists(_configPath))
        {
            return false;
        }

        try
        {
            var deserializer = new DeserializerBuilder()
                .WithNamingConvention(CamelCaseNamingConvention.Instance)
                .IgnoreUnmatchedProperties()
                .Build();
            var config = deserializer.Deserialize<MxLintConfig>(File.ReadAllText(_configPath));
            return config?.Enabled ?? true;
        }
        catch (Exception ex)
        {
            // An unreadable config still means the user set MxLint up here; the lint run reports the error.
            LogDebug($"Could not read enabled flag from {_configPath}: {ex.Message}");
            return true;
        }
    }

    /// <summary>Enables MxLint for the project, creating mxlint.yaml when it does not exist yet.</summary>
    public async Task Enable()
    {
        EnsureCacheDirectory();
        var config = File.Exists(_configPath) ? await ReadConfig() : CreateDefaultConfig();
        config.Enabled = true;
        await WriteConfig(config);
        LogInfo("MxLint enabled for this project.");
    }

    /// <summary>
    /// Disables MxLint for the project. With <paramref name="removeFiles"/> mxlint.yaml, the modelsource folder
    /// (only when it lies inside the project) and MxLint's files in .mendix-cache are deleted; otherwise
    /// mxlint.yaml is kept with <c>enabled: false</c>.
    /// </summary>
    public async Task Disable(bool removeFiles)
    {
        await LintRunLock.WaitAsync();
        try
        {
            if (!removeFiles)
            {
                if (File.Exists(_configPath))
                {
                    var config = await ReadConfig();
                    config.Enabled = false;
                    await WriteConfig(config);
                }
                _logService.Info("MxLint disabled for this project; files kept.");
                return;
            }

            var current = File.Exists(_configPath) ? await ReadConfig() : CreateDefaultConfig();
            var projectRoot = _model.Root.DirectoryPath;
            var toDelete = new List<string>
            {
                ResolveProjectPath(string.IsNullOrWhiteSpace(current.Modelsource) ? "modelsource" : current.Modelsource),
                ResolveProjectPath(string.IsNullOrWhiteSpace(current.Rules?.Path) ? ".mendix-cache/rules" : current.Rules.Path),
                ResolveProjectPath(string.IsNullOrWhiteSpace(current.Cache?.Directory) ? ".mendix-cache/mxlint" : current.Cache.Directory),
                Path.Combine(_cachePath, "mxlint-baseline"),
            };

            foreach (var directory in toDelete)
            {
                // Never delete the project itself or anything outside it.
                if (!IsSameOrAncestorPath(projectRoot, directory) || PathsEqual(projectRoot, directory)
                    || PathsEqual(_cachePath, directory))
                {
                    continue;
                }
                DeleteDirectory(directory);
            }

            if (Directory.Exists(_cachePath))
            {
                foreach (var file in Directory.EnumerateFiles(_cachePath))
                {
                    var name = Path.GetFileName(file);
                    if (name.StartsWith("mxlint", StringComparison.OrdinalIgnoreCase)
                        || name.StartsWith("lint-results", StringComparison.OrdinalIgnoreCase))
                    {
                        File.SetAttributes(file, FileAttributes.Normal);
                        File.Delete(file);
                    }
                }
            }

            if (File.Exists(_configPath))
            {
                File.Delete(_configPath);
            }

            _logService.Info("MxLint disabled for this project; MxLint files removed.");
        }
        finally
        {
            LintRunLock.Release();
        }
    }

    public async Task<(bool Diff, bool AutoRefresh)> GetUiSettings()
    {
        // Read-only: must not create mxlint.yaml in projects where MxLint is not enabled.
        var config = await ReadConfig();
        config.Ui ??= new MxLintConfigUi();
        return (config.Ui.Diff ?? true, config.Ui.AutoRefresh ?? true);
    }

    public async Task SaveUiSettings(bool? diff = null, bool? autoRefresh = null)
    {
        if (!IsEnabled())
        {
            LogDebug("MxLint is not enabled for this project; not saving UI settings.");
            return;
        }

        EnsureCacheDirectory();
        await EnsureConfigFile();
        var config = await ReadConfig();
        config.Ui ??= new MxLintConfigUi();

        if (diff.HasValue)
        {
            config.Ui.Diff = diff.Value;
        }
        if (autoRefresh.HasValue)
        {
            config.Ui.AutoRefresh = autoRefresh.Value;
        }

        await WriteConfig(config);
    }

    private async Task RunProcess(string arguments, string operationName)
    {
        var exitCode = await RunProcessAllowNonZero(arguments, operationName);
        if (exitCode != 0)
        {
            throw new InvalidOperationException($"{operationName} failed with exit code {exitCode}");
        }
    }

    private async Task<int> RunProcessAllowNonZero(string arguments, string operationName)
    {
        LogInfo($"{operationName}...");
        LogDebug($"Executable: {_executablePath}; Arguments: {arguments}");
        var startInfo = new ProcessStartInfo
        {
            FileName = _executablePath,
            Arguments = arguments,
            WorkingDirectory = _model.Root.DirectoryPath,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };

        using var process = new Process { StartInfo = startInfo };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data != null)
            {
                LogDebug($"[cli] {e.Data}");
            }
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (e.Data != null)
            {
                // The CLI (logrus) writes all logs to stderr, including routine progress.
                // Only surface genuine warnings/errors at error level; the rest is debug noise.
                if (IsCliErrorLine(e.Data))
                {
                    LogError($"[cli] {e.Data}");
                }
                else
                {
                    LogDebug($"[cli] {e.Data}");
                }
            }
        };

        await StartCliProcess(process);
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        await process.WaitForExitAsync();
        LogDebug($"Finished {operationName} with exit code {process.ExitCode}");
        return process.ExitCode;
    }

    /// <summary>
    /// Antivirus scanners briefly lock a freshly downloaded (unsigned) CLI, which makes starting it fail with
    /// "Access is denied"; retry for a short while instead of failing the lint run.
    /// </summary>
    private async Task StartCliProcess(Process process)
    {
        const int accessDenied = 5;
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                process.Start();
                return;
            }
            catch (System.ComponentModel.Win32Exception ex) when (ex.NativeErrorCode == accessDenied && attempt < 10)
            {
                LogDebug($"CLI could not be started yet (access denied, attempt {attempt}); retrying.");
                await Task.Delay(TimeSpan.FromSeconds(2));
            }
        }
    }

    private async Task EnsureCli()
    {
        var currentOsPlatform = GetCurrentOSPlatform();
        var cliVersion = await ResolveConfiguredCliVersion();
        var cliAssetName = ResolveCliAssetName(cliVersion, currentOsPlatform, RuntimeInformation.OSArchitecture);
        var candidates = ResolveCliAssetCandidates(cliAssetName);
        LogDebug($"CLI resolution: platform={currentOsPlatform}, arch={RuntimeInformation.OSArchitecture}, configuredVersion={cliVersion}, assets={string.Join(", ", candidates)}");

        foreach (var candidate in candidates)
        {
            var localPath = Path.Combine(_cachePath, ResolveLocalExecutableName(candidate));
            if (File.Exists(localPath))
            {
                _executablePath = localPath;
                LogDebug($"CLI already exists for version {cliVersion} at {_executablePath}");
                return;
            }
        }

        var cliBaseUrl = $"https://github.com/mxlint/mxlint-cli/releases/download/{cliVersion}/";
        using var client = new HttpClient();
        client.DefaultRequestHeaders.UserAgent.ParseAdd("MxLintExtension/1.0");
        foreach (var candidate in candidates)
        {
            var downloadUrl = $"{cliBaseUrl}{candidate}";
            LogInfo($"CLI not found. Downloading CLI from {downloadUrl}");
            using var response = await client.GetAsync(downloadUrl);
            LogDebug($"CLI download response status: {(int)response.StatusCode} {response.ReasonPhrase}");
            if (response.StatusCode == System.Net.HttpStatusCode.NotFound && candidate != candidates[^1])
            {
                continue;
            }

            response.EnsureSuccessStatusCode();
            _executablePath = Path.Combine(_cachePath, ResolveLocalExecutableName(candidate));
            await using (var fs = new FileStream(_executablePath, FileMode.CreateNew))
            {
                await response.Content.CopyToAsync(fs);
            }
            var fileSize = new FileInfo(_executablePath).Length;
            LogInfo($"CLI downloaded successfully to {_executablePath} ({fileSize} bytes)");
            EnsureExecutablePermissions(currentOsPlatform);
            return;
        }
    }

    /// <summary>
    /// Windows releases publish signed executables, but some releases (e.g. v3.19.0) only ship unsigned ones,
    /// so the unsigned asset is used as fallback.
    /// </summary>
    internal static IReadOnlyList<string> ResolveCliAssetCandidates(string cliAssetName)
    {
        const string signedSuffix = "-signed.exe";
        return cliAssetName.EndsWith(signedSuffix, StringComparison.Ordinal)
            ? new[] { cliAssetName, cliAssetName[..^signedSuffix.Length] + ".exe" }
            : new[] { cliAssetName };
    }

    private async Task<string> ResolveConfiguredCliVersion()
    {
        var config = await ReadConfig();
        var cliVersion = ResolveCliVersion(config.Cli?.Version);
        if (cliVersion == "latest")
        {
            cliVersion = await GetLatestGithubRelease();
        }
        LogDebug($"Resolved CLI version from config: raw='{config.Cli?.Version ?? "<null>"}', effective='{cliVersion}'");
        return cliVersion;
    }

    private async Task<string> GetLatestGithubRelease()
    {
        var releases = await GetGithubReleaseList();
        releases.Sort((a, b) => Compare(b.TagName, a.TagName));
        return releases[0].TagName;
    }

    private async Task<List<GitHubRelease>> GetGithubReleaseList()
    {
        string apiUrl = $"https://api.github.com/repos/mxlint/mxlint-cli/releases";
        using var client = new HttpClient();
        client.DefaultRequestHeaders.UserAgent.ParseAdd("MxLintExtension/1.0");
        var response = await client.GetAsync(apiUrl);
        response.EnsureSuccessStatusCode();
        await using var stream = await response.Content.ReadAsStreamAsync();
        List<GitHubRelease>? releases = await JsonSerializer.DeserializeAsync<List<GitHubRelease>>(stream);
        if (releases == null)
        {
            throw new InsufficientExecutionStackException("Unable to parse Github releases.");
        }
        return releases;
    }

    public static int Compare(string a, string b) => Parse(a).CompareTo(Parse(b));

    public static Version Parse(string value) =>
        Version.TryParse(value?.Trim().TrimStart('v', 'V'), out var v)
            ? v
            : new Version(0, 0, 0);

    internal static string ResolveCliVersion(string? configuredVersion)
    {
        return string.IsNullOrWhiteSpace(configuredVersion)
            ? DefaultCliVersion
            : configuredVersion.Trim();
    }

    internal static string ResolveCliAssetName(string cliVersion, OSPlatform osPlatform, Architecture architecture)
    {
        var normalizedVersion = ResolveCliVersion(cliVersion);
        if (osPlatform == OSPlatform.Windows)
        {
            return architecture switch
            {
                Architecture.Arm64 => $"mxlint-{normalizedVersion}-windows-arm64-signed.exe",
                _ => $"mxlint-{normalizedVersion}-windows-amd64-signed.exe"
            };
        }

        if (osPlatform == OSPlatform.OSX)
        {
            return architecture switch
            {
                Architecture.Arm64 => $"mxlint-{normalizedVersion}-darwin-arm64",
                _ => $"mxlint-{normalizedVersion}-darwin-amd64"
            };
        }

        return architecture switch
        {
            Architecture.Arm64 => $"mxlint-{normalizedVersion}-linux-arm64",
            _ => $"mxlint-{normalizedVersion}-linux-amd64"
        };
    }

    internal static string ResolveLocalExecutableName(string cliAssetName)
    {
        return cliAssetName;
    }

    private static OSPlatform GetCurrentOSPlatform()
    {
        if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
        {
            return OSPlatform.Windows;
        }

        if (RuntimeInformation.IsOSPlatform(OSPlatform.OSX))
        {
            return OSPlatform.OSX;
        }

        return OSPlatform.Linux;
    }

    private void EnsureExecutablePermissions(OSPlatform osPlatform)
    {
        if (OperatingSystem.IsWindows() || osPlatform == OSPlatform.Windows)
        {
            LogDebug("Skipping executable permission update on Windows.");
            return;
        }

        try
        {
            File.SetUnixFileMode(
                _executablePath,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
                UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
            LogDebug($"Executable permissions updated for {_executablePath}");
        }
        catch (Exception ex)
        {
            LogError($"Unable to set executable permissions on CLI: {ex.Message}", ex);
        }
    }

    private void EnsureCacheDirectory()
    {
        if (!Directory.Exists(_cachePath))
        {
            Directory.CreateDirectory(_cachePath);
        }
    }

    public async Task EnsureConfigFile()
    {
        if (File.Exists(_configPath))
        {
            LogDebug("MxLint config already exists.");
            return;
        }

        EnsureCacheDirectory();
        var config = CreateDefaultConfig();
        await WriteConfig(config);
        LogInfo($"Created default MxLint config at {_configPath}");
    }

    private async Task<MxLintConfig> ReadConfig()
    {
        if (!File.Exists(_configPath))
        {
            return CreateDefaultConfig();
        }

        var yaml = await File.ReadAllTextAsync(_configPath);
        var deserializer = new DeserializerBuilder()
            .WithNamingConvention(CamelCaseNamingConvention.Instance)
            .IgnoreUnmatchedProperties()
            .Build();

        var config = deserializer.Deserialize<MxLintConfig>(yaml);
        LogDebug($"Read config from {_configPath}");
        return config ?? CreateDefaultConfig();
    }

    private async Task WriteConfig(MxLintConfig config)
    {
        var serializer = new SerializerBuilder()
            .WithNamingConvention(CamelCaseNamingConvention.Instance)
            .Build();

        var yaml = serializer.Serialize(config);
        await File.WriteAllTextAsync(_configPath, yaml, Encoding.UTF8);
        LogDebug($"Wrote config to {_configPath}");
    }

    private MxLintConfig CreateDefaultConfig()
    {
        return new MxLintConfig
        {
            Rules = new MxLintConfigRules
            {
                Path = ".mendix-cache/rules",
                Rulesets = new List<string>
                {
                    "https://github.com/mxlint/mxlint-rules/releases/download/v3.3.0/rules-v3.3.0.zip"
                }
            },
            Lint = new MxLintConfigLint
            {
                XunitReport = "",
                JsonFile = ".mendix-cache/lint-results.json",
                IgnoreNoqa = false,
                Concurrency = 4,
                RegoTrace = false,
                Skip = new Dictionary<string, List<MxLintConfigSkipRule>>()
            },
            Cache = new MxLintConfigCache
            {
                Directory = ".mendix-cache/mxlint",
                Enable = true
            },
            Modelsource = "modelsource",
            ProjectDirectory = ".",
            Export = new MxLintConfigExport
            {
                Filter = ".*",
                Raw = false,
                Appstore = false
            },
            Cli = new MxLintConfigCli
            {
                Version = DefaultCliVersion
            }
        };
    }

    private static string NormalizeDocumentPath(string value)
    {
        var normalized = value.Trim().Replace("\\", "/");
        normalized = normalized.TrimStart('/');
        normalized = normalized.StartsWith("./", StringComparison.Ordinal) ? normalized[2..] : normalized;
        return normalized;
    }

    private static string NormalizeRuleNumber(string value)
    {
        return value.Trim();
    }

    internal static bool IsCliErrorLine(string line)
    {
        return line.Contains("level=error", StringComparison.OrdinalIgnoreCase)
            || line.Contains("level=fatal", StringComparison.OrdinalIgnoreCase)
            || line.Contains("level=warning", StringComparison.OrdinalIgnoreCase)
            || !line.Contains("level=", StringComparison.OrdinalIgnoreCase);
    }

    private void LogInfo(string message) => Log("INFO", message);

    private void LogDebug(string message) => Log("DEBUG", message);

    private void LogError(string message, Exception? exception = null)
    {
        var fullMessage = exception == null ? message : $"{message}{Environment.NewLine}{exception}";
        Log("ERROR", fullMessage);
    }

    private void Log(string level, string message)
    {
        var line = $"[{DateTime.UtcNow:yyyy-MM-dd HH:mm:ss.fff}Z] [{level}] {message}";

        try
        {
            // Projects that do not use MxLint must stay untouched, so only write the log file once MxLint is set up.
            if (File.Exists(_configPath))
            {
                if (!Directory.Exists(_cachePath))
                {
                    Directory.CreateDirectory(_cachePath);
                }

                File.AppendAllText(_logFilePath, line + Environment.NewLine);
            }
        }
        catch
        {
            // File logging must never block extension execution.
        }

        switch (level)
        {
            case "ERROR":
                _logService.Error(message);
                break;
            case "DEBUG":
                _logService.Debug(message);
                break;
            default:
                _logService.Info(message);
                break;
        }
    }
}

public sealed class NoqaDocumentRules
{
    public string Document { get; set; } = string.Empty;
    public List<string> Rules { get; set; } = new();
    public string Reason { get; set; } = string.Empty;
}

public sealed class MxLintConfig
{
    /// <summary>
    /// Whether MxLint is used in this project. Null (key absent) counts as enabled so existing
    /// configurations keep working; projects without mxlint.yaml are disabled.
    /// </summary>
    [YamlMember(DefaultValuesHandling = DefaultValuesHandling.OmitNull)]
    public bool? Enabled { get; set; }
    public MxLintConfigRules Rules { get; set; } = new();
    public MxLintConfigLint Lint { get; set; } = new();
    public MxLintConfigCache Cache { get; set; } = new();
    public MxLintConfigExport Export { get; set; } = new();
    public MxLintConfigServe Serve { get; set; } = new();
    public MxLintConfigCli Cli { get; set; } = new();
    public MxLintConfigUi Ui { get; set; } = new();
    public string Modelsource { get; set; } = "modelsource";
    public string ProjectDirectory { get; set; } = ".";
}

public sealed class MxLintConfigRules
{
    public string Path { get; set; } = ".mendix-cache/rules";
    public List<string> Rulesets { get; set; } = new();
}

public sealed class MxLintConfigLint
{
    public string XunitReport { get; set; } = "";
    public string JsonFile { get; set; } = "";
    public bool IgnoreNoqa { get; set; }
    public int Concurrency { get; set; } = 4;
    public bool RegoTrace { get; set; }
    public Dictionary<string, List<MxLintConfigSkipRule>> Skip { get; set; } = new();
}

public sealed class MxLintConfigCache
{
    public string Directory { get; set; } = ".mendix-cache/mxlint";
    public bool Enable { get; set; } = true;
}

public sealed class MxLintConfigExport
{
    public string Filter { get; set; } = ".*";
    public bool Raw { get; set; }
    public bool Appstore { get; set; }
}

public sealed class MxLintConfigServe
{
    public int Port { get; set; } = 8082;
    public int Debounce { get; set; } = 500;
}

public sealed class MxLintConfigCli
{
    public string Version { get; set; } = MxLint.DefaultCliVersion;
}

public sealed class MxLintConfigUi
{
    public List<string> Bookmarks { get; set; } = new();
    /// <summary>When true, lint uses --diff. Null means default (true).</summary>
    public bool? Diff { get; set; }
    /// <summary>When true, extension auto-runs lint on refresh. Null means default (true).</summary>
    public bool? AutoRefresh { get; set; }
}

public sealed class MxLintConfigSkipRule
{
    public string Rule { get; set; } = string.Empty;
    public string Reason { get; set; } = string.Empty;
    public string Date { get; set; } = string.Empty;
}

public sealed class GitHubRelease
{
    [JsonPropertyName("tag_name")]
    public string TagName { get; set; } = string.Empty;
}