using com.cinaq.MxLintExtension.Core;
using MxLintExtension.Tests.Helpers;
using Xunit;

namespace MxLintExtension.Tests;

public class ModeResultsTests
{
    private const string DiffResults = "{\"testsuites\":[{\"name\":\"diff\"}],\"rules\":[]}";

    public ModeResultsTests()
    {
        Environment.SetEnvironmentVariable("GIT_CEILING_DIRECTORIES",
            Path.GetTempPath().TrimEnd(Path.DirectorySeparatorChar));
    }

    [Fact]
    public async Task ActivateModeResults_SwitchesBetweenDiffAndFullResults()
    {
        using var fixture = new TestFixture();
        var mprPath = Path.Combine(fixture.ProjectDir, "App.mpr");
        await File.WriteAllTextAsync(mprPath, "model");
        var resultsPath = Path.Combine(fixture.CachePath, "lint-results.json");
        Directory.CreateDirectory(fixture.CachePath);
        await File.WriteAllTextAsync(resultsPath, DiffResults);
        var diff = new MxLint(fixture.Model, fixture.LogService) { DiffMode = true };
        var full = new MxLint(fixture.Model, fixture.LogService) { DiffMode = false };
        await diff.SaveModeResults(await diff.ComputeResultsStamp());

        Assert.False(await full.ActivateModeResults());
        Assert.Equal("{\"testsuites\":[],\"rules\":[]}", await File.ReadAllTextAsync(resultsPath));

        Assert.True(await diff.ActivateModeResults());
        Assert.Equal(DiffResults, await File.ReadAllTextAsync(resultsPath));
    }

    [Fact]
    public async Task ActivateModeResults_UiSettingChangedAfterLint_KeepsResultsCurrent()
    {
        using var fixture = new TestFixture();
        await File.WriteAllTextAsync(Path.Combine(fixture.ProjectDir, "App.mpr"), "model");
        var resultsPath = Path.Combine(fixture.CachePath, "lint-results.json");
        Directory.CreateDirectory(fixture.CachePath);
        await File.WriteAllTextAsync(resultsPath, DiffResults);
        var diff = new MxLint(fixture.Model, fixture.LogService) { DiffMode = true };
        await diff.EnsureConfigFile();
        await diff.SaveModeResults(await diff.ComputeResultsStamp());

        await diff.SaveUiSettings(diff: false);
        await diff.SaveUiSettings(diff: true);

        Assert.True(await diff.ActivateModeResults());
    }

    [Fact]
    public async Task ActivateModeResults_ModelSavedAfterLint_ShowsCachedResultsAsOutdated()
    {
        using var fixture = new TestFixture();
        var mprPath = Path.Combine(fixture.ProjectDir, "App.mpr");
        await File.WriteAllTextAsync(mprPath, "model");
        var resultsPath = Path.Combine(fixture.CachePath, "lint-results.json");
        Directory.CreateDirectory(fixture.CachePath);
        await File.WriteAllTextAsync(resultsPath, DiffResults);
        var diff = new MxLint(fixture.Model, fixture.LogService) { DiffMode = true };
        await diff.SaveModeResults(await diff.ComputeResultsStamp());
        await File.WriteAllTextAsync(resultsPath, "{\"testsuites\":[],\"rules\":[]}");

        File.SetLastWriteTimeUtc(mprPath, File.GetLastWriteTimeUtc(mprPath).AddMinutes(1));

        Assert.False(await diff.ActivateModeResults());
        Assert.Equal(DiffResults, await File.ReadAllTextAsync(resultsPath));
    }
}
