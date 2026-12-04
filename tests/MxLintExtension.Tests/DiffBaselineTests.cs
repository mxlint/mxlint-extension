using com.cinaq.MxLintExtension.Core;
using MxLintExtension.Tests.Helpers;
using Xunit;

namespace MxLintExtension.Tests;

public class DiffBaselineTests
{
    public DiffBaselineTests()
    {
        // Ignore git repositories above the temp folder (e.g. a user profile that is itself a repo).
        Environment.SetEnvironmentVariable("GIT_CEILING_DIRECTORIES",
            Path.GetTempPath().TrimEnd(Path.DirectorySeparatorChar));
    }

    [Fact]
    public async Task ResolveProjectHead_MprNotTrackedInEnclosingRepo_ReturnsNull()
    {
        using var fixture = new TestFixture();
        await InitGitRepo(fixture.ProjectDir);
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "readme.txt"), "parent repo");
        await CommitAll(fixture.ProjectDir, "parent");
        var appDir = Directory.CreateDirectory(Path.Combine(fixture.ProjectDir, "app")).FullName;
        await File.WriteAllTextAsync(Path.Combine(appDir, "App.mpr"), "untracked model");

        var head = await new MxLint(fixture.Model, fixture.LogService).ResolveProjectHead(appDir);

        Assert.Null(head);
    }

    [Fact]
    public async Task ResolveProjectHead_TrackedMprInSubfolder_ReturnsHeadAndMprContents()
    {
        using var fixture = new TestFixture();
        await InitGitRepo(fixture.ProjectDir);
        var appDir = Directory.CreateDirectory(Path.Combine(fixture.ProjectDir, "app")).FullName;
        await File.WriteAllTextAsync(Path.Combine(appDir, "App.mpr"), "model");
        Directory.CreateDirectory(Path.Combine(appDir, "mprcontents", "ab"));
        await File.WriteAllTextAsync(Path.Combine(appDir, "mprcontents", "ab", "unit.mxunit"), "unit");
        await CommitAll(fixture.ProjectDir, "app");
        var expectedSha = (await MxLint.RunGit(fixture.ProjectDir, "rev-parse", "HEAD")).StdOut.Trim();

        var head = await new MxLint(fixture.Model, fixture.LogService).ResolveProjectHead(appDir);

        Assert.NotNull(head);
        Assert.Equal(expectedSha, head!.Sha);
        Assert.Equal("App.mpr", head.MprFileName);
        Assert.True(head.HasMprContents);
    }

    [Fact]
    public async Task ExtractHeadModel_ExtractsCommittedModelInsteadOfWorkingCopy()
    {
        using var fixture = new TestFixture();
        await InitGitRepo(fixture.ProjectDir);
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "App.mpr"), "committed");
        Directory.CreateDirectory(Path.Combine(fixture.ProjectDir, "mprcontents", "ab"));
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "mprcontents", "ab", "unit.mxunit"), "committed unit");
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "other.txt"), "not part of the model");
        await CommitAll(fixture.ProjectDir, "model");
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "App.mpr"), "uncommitted change");
        var head = await new MxLint(fixture.Model, fixture.LogService).ResolveProjectHead(fixture.ProjectDir);
        var destination = Path.Combine(fixture.ProjectDir, ".mendix-cache", "extract");
        Directory.CreateDirectory(destination);

        await MxLint.ExtractHeadModel(fixture.ProjectDir, head!, destination);

        Assert.Equal("committed", await File.ReadAllTextAsync(Path.Combine(destination, "App.mpr")));
        Assert.Equal("committed unit", await File.ReadAllTextAsync(Path.Combine(destination, "mprcontents", "ab", "unit.mxunit")));
        Assert.False(File.Exists(Path.Combine(destination, "other.txt")));
    }

    [Fact]
    public async Task BaselineCommitThenReset_LeavesOnlyCurrentChangesForDiff()
    {
        using var fixture = new TestFixture();
        var modelsource = Directory.CreateDirectory(Path.Combine(fixture.ProjectDir, "modelsource")).FullName;
        await InitGitRepo(modelsource);
        // State left behind by earlier exports, including a stale file of a document that no longer exists.
        await WriteFiles(modelsource, ("Unchanged.yaml", "same"), ("Changed.yaml", "old"), ("Stale.yaml", "stale"));
        await CommitAll(modelsource, "previous snapshot");
        await File.WriteAllTextAsync(Path.Combine(modelsource, "Untracked.yaml"), "leftover");

        MxLint.ClearModelsourceWorkingTree(modelsource);
        // Simulate exporting the project HEAD model.
        await WriteFiles(modelsource, ("Unchanged.yaml", "same"), ("Changed.yaml", "old"), ("DeletedNow.yaml", "deleted"));
        await MxLint.CommitBaselineTree(modelsource, "abc123", "abc123|cli|key");
        await MxLint.ResetModelsourceToBaseline(modelsource);
        // Simulate exporting the current model over the reset working tree.
        await WriteFiles(modelsource, ("Unchanged.yaml", "same"), ("Changed.yaml", "new"), ("Added.yaml", "added"));

        var modified = (await MxLint.RunGit(modelsource, "diff", "--name-only", "--diff-filter=ACMR")).StdOut;
        var untracked = (await MxLint.RunGit(modelsource, "ls-files", "--others", "--exclude-standard")).StdOut;
        var changed = (modified + "\n" + untracked).Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        Assert.Equal(new[] { "Added.yaml", "Changed.yaml" }, changed.OrderBy(name => name).ToArray());
        Assert.False(File.Exists(Path.Combine(modelsource, "Stale.yaml")));
        Assert.False(File.Exists(Path.Combine(modelsource, "Untracked.yaml")));
        Assert.True(Directory.Exists(Path.Combine(modelsource, ".git")));
        Assert.Equal("abc123|cli|key", await MxLint.ReadBaselineKey(modelsource));
    }

    [Fact]
    public async Task PrepareDiffBaseline_ModelsourceIsProjectDirectory_Throws()
    {
        using var fixture = new TestFixture();
        Directory.CreateDirectory(fixture.CachePath);
        await File.WriteAllTextAsync(fixture.ConfigPath, "modelsource: .\nprojectDirectory: .\n");
        var mxlint = new MxLint(fixture.Model, fixture.LogService) { DiffMode = true };

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => mxlint.PrepareDiffBaseline());

        Assert.Contains("dedicated modelsource folder", ex.Message);
    }

    private static async Task WriteFiles(string directory, params (string Name, string Content)[] files)
    {
        foreach (var (name, content) in files)
        {
            await File.WriteAllTextAsync(Path.Combine(directory, name), content);
        }
    }

    private static async Task InitGitRepo(string directory)
    {
        await RunGit(directory, "init", "-q");
        await RunGit(directory, "config", "user.name", "mxlint-test");
        await RunGit(directory, "config", "user.email", "mxlint-test@localhost");
        await RunGit(directory, "config", "core.autocrlf", "false");
    }

    private static async Task CommitAll(string directory, string message)
    {
        await RunGit(directory, "add", "-A");
        await RunGit(directory, "commit", "-q", "-m", message);
    }

    private static async Task RunGit(string directory, params string[] args)
    {
        var result = await MxLint.RunGit(directory, args);
        if (result.ExitCode != 0)
        {
            throw new InvalidOperationException($"git {string.Join(' ', args)} failed: {result.StdErr}\n{result.StdOut}");
        }
    }
}
